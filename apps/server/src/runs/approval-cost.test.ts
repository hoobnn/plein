import {
  adoptResult,
  connect,
  createElement,
  currentResult,
  removeEdges,
  replaceInput,
  setParams,
  setText,
} from '@plein/doc'
import { SHOT_ANALYSIS_TYPE } from '@plein/nodes'
import type { ImpactReport } from '@plein/protocol'
import { mockProvider } from '@plein/providers'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  addCharacter,
  addNode,
  bootServer,
  createCanvas,
  makeNode,
  mockSettings,
  request,
  until,
} from '../testing'
import { estimateRun } from './estimate'

afterEach(() => vi.restoreAllMocks())

async function fixture() {
  const { server } = await bootServer()
  mockSettings(server, {})
  const { id, doc } = await createCanvas(server)
  const runs = server.runs
  const run = async (node: string) => {
    const job = runs.start(id, node, 'local')
    expect(await runs.wait(job)).toBe('succeeded')
    await until(() => !runs.isRunning(id, node))
    return job
  }
  const done = (group: string) => until(() => runs.groupState(group, 'local')?.summary)
  const report = async () =>
    (await (await request(server, `/api/canvases/${id}/impact`)).json()) as ImpactReport
  const submit = vi.spyOn(mockProvider, 'submit')
  return { server, runs, id, doc, run, done, report, submit }
}

const price = { amount: 0.5, currency: 'CNY' }

describe('按实际提交次数估价', () => {
  it('视频每条提交一次，图片多张只提交一次。改动上游后区分确定和可能追加的费用', async () => {
    const { runs, doc, id, run, server, report, submit } = await fixture()
    const image = addNode(doc, 'plein/image', { params: { prompt: '山', count: 4 } })
    const video = addNode(doc, 'plein/video', {
      nodeVersion: makeNode('plein/video')!.nodeVersion,
      params: { prompt: '树', mode: 'image' },
    })
    expect(connect(doc, [image, 'images'], [video, 'images'])).toBeTruthy()
    const estimate = (node: string, scope: 'upstream' | 'node' = 'node') =>
      estimateRun(runs, id, 'local', { id: node, scope })
    expect(await estimate(image)).toMatchObject({ calls: 1, cost: { unknown: 1 } })
    await run(image)
    expect(submit).toHaveBeenCalledTimes(1)
    for (const count of [1, 2, 3, 4]) {
      setParams(doc, video, { count })
      expect(await estimate(video)).toMatchObject({
        calls: count,
        cost: { unknown: count },
        max_cost: { unknown: count },
      })
    }
    await run(video)
    expect(submit.mock.calls.filter(([r]) => r.capability === 'video.generate')).toHaveLength(4)
    expect(await estimate(video, 'upstream')).toMatchObject({ calls: 0, maybe_calls: 0 })
    const prices = vi.spyOn(runs, 'priceOf').mockReturnValue(price)
    const cost = { prices: [{ currency: 'CNY', amount: 2 }], unknown: 0 }
    expect(await estimate(video)).toMatchObject({ calls: 4, cost, max_cost: cost })
    const edits = [{ id: video, params: { prompt: '树木' } }]
    const plan = await server.plans.propose(id, 'local', { summary: '改视频', edits })
    expect(plan.estimate.full).toMatchObject({
      calls: 4,
      cost: { amount: 2, currency: 'CNY', unknown: 0 },
    })
    setParams(doc, video, edits[0]!.params)
    expect((await report()).summary).toMatchObject({
      pending: 4,
      cost: { amount: 2, currency: 'CNY', unknown: 0 },
    })
    setParams(doc, video, { prompt: '树' })
    setParams(doc, image, { prompt: '雪山' })
    expect(await estimate(video, 'upstream')).toMatchObject({
      calls: 1,
      maybe_calls: 4,
      cost: { prices: [price] },
      max_cost: { prices: [{ currency: 'CNY', amount: 2.5 }] },
    })
    prices.mockReturnValue(undefined)
    expect(await estimate(video, 'upstream')).toMatchObject({
      calls: 1,
      maybe_calls: 4,
      cost: { unknown: 1 },
      max_cost: { unknown: 5 },
    })
  })

  it('本地拉片为零次；整组运行沿用已保留结果，显式重做仍按一次计', async () => {
    const { server, runs, doc, id, run, report, submit } = await fixture()
    const local = addNode(doc, SHOT_ANALYSIS_TYPE)
    expect(await estimateRun(runs, id, 'local', { id: local, scope: 'node' })).toMatchObject({
      nodes: [{ will_run: 'local', calls: 0 }],
      calls: 0,
      maybe_calls: 0,
      cost: { unknown: 0 },
      max_cost: { unknown: 0 },
    })
    const frame = createElement(doc, { kind: 'frame', x: 0, y: 0, w: 800, h: 800 })
    const image = addNode(doc, 'plein/image', { parentId: frame, params: { prompt: '甲' } })
    await run(image)
    setParams(doc, image, { prompt: '乙' })
    const node = (await report()).nodes[0]!
    const kept = await request(server, `/api/canvases/${id}/impact/keep`, {
      method: 'POST',
      body: JSON.stringify({ nodes: [{ nodeId: image, inputHash: node.inputHash }] }),
    })
    expect(kept.ok).toBe(true)
    expect(await estimateRun(runs, id, 'local', { id: frame, scope: 'frame' })).toMatchObject({
      nodes: [{ id: image, will_run: 'reused', calls: 0 }],
      calls: 0,
      maybe_calls: 0,
      cost: { unknown: 0 },
    })
    expect(await estimateRun(runs, id, 'local', { id: image, scope: 'node' })).toMatchObject({
      calls: 1,
      cost: { unknown: 1 },
    })
    expect(submit).toHaveBeenCalledTimes(1)
  })
})

describe('修改方案确认', () => {
  it.each(['改文字', '改角色图', '换线', '无关编辑'])(
    '尚缺首个上游结果且%s，批准前检查其余已知输入',
    async (change) => {
      const { server, doc, id, submit, done } = await fixture()
      const up = addNode(doc, 'plein/llm', { params: { prompt: '初稿' } })
      const target = addNode(doc, 'plein/image', { params: { prompt: '草图' } })
      const text = createElement(doc, { kind: 'markdown', x: 0, y: 0, w: 100, h: 100 })
      setText(doc, text, '白天')
      const card = addCharacter(doc, '林夏', {})
      const image = (key: string) =>
        createElement(doc, { kind: 'image', assetId: key.repeat(64), x: 0, y: 0, w: 100, h: 100 })
      const portrait = connect(doc, [image('a'), 'image'], [card, 'references'])!
      expect(connect(doc, [up, 'text'], [target, 'prompt'])).toBeTruthy()
      const edge = connect(doc, [text, 'text'], [target, 'prompt'])!
      const plan = await server.plans.propose(id, 'local', {
        summary: '改脚本和插图',
        edits: [
          { id: up, params: { prompt: '新稿' } },
          { id: target, params: { prompt: '@林夏 行走' } },
        ],
      })
      expect(plan.estimate.full.calls).toBe(2)
      if (change === '改文字') setText(doc, text, '晚上')
      if (change === '改角色图')
        expect(replaceInput(doc, portrait.id, [image('b'), 'image'])).toBe(true)
      if (change === '换线') {
        const replacement = addNode(doc, 'plein/text', { params: { text: '白天' } })
        expect(replaceInput(doc, edge.id, [replacement, 'text'])).toBe(true)
      }
      if (change === '无关编辑') addNode(doc, 'plein/text', { params: { text: '笔记' } })
      const applied = await server.plans.apply(
        plan.id,
        'local',
        { scope: 'full' },
        {
          write: (fn) => server.rooms.withDoc(id, fn),
        },
      )
      if (change === '无关编辑') {
        expect(applied.status).toBe('applied')
        expect(await done(applied.applied!.groupId!)).toMatchObject({ succeeded: 2 })
        expect(submit).toHaveBeenCalledTimes(2)
      } else {
        expect(applied).toMatchObject({ status: 'stale', changed: [target] })
        expect(doc.get(up)!.params!.prompt).toBe('初稿')
        expect(doc.get(target)!.params!.prompt).toBe('草图')
        expect(submit).not.toHaveBeenCalled()
      }
    },
  )

  it.each([true, false])('新增引用改图=%s，改图则方案作废，未改仍沿用候选', async (swap) => {
    const { server, runs, doc, id, run, submit, done } = await fixture()
    const image = (key: string) =>
      createElement(doc, { kind: 'image', assetId: key.repeat(64), x: 0, y: 0, w: 100, h: 100 })
    const a = image('a'),
      b = image('b')
    const card = addCharacter(doc, '林夏', {})
    const edge = connect(doc, [a, 'image'], [card, 'references'])!
    const params = { prompt: '@林夏 走进屋内' }
    const target = addNode(doc, 'plein/image', { params })
    await run(target)
    setParams(doc, target, { prompt: '空镜' })
    const job = await run(target)
    adoptResult(doc, target, doc.get(target)!.results!.find((r) => r.runId === job)!.id)
    submit.mockClear()
    const plan = await server.plans.propose(id, 'local', {
      summary: '加人',
      edits: [{ id: target, params }],
    })
    expect(plan.targets[0]!.refs[0]!.sent[0]).toBe(doc.get(a)!.assetId)
    expect(plan.estimate.images).toMatchObject({ calls: 0, cached: 1 })
    if (swap) expect(replaceInput(doc, edge.id, [b, 'image'])).toBe(true)
    const start = vi.spyOn(runs, 'runImpact')
    const applied = await server.plans.apply(
      plan.id,
      'local',
      { scope: 'images' },
      { write: (fn) => server.rooms.withDoc(id, fn) },
    )
    if (swap) {
      expect(applied.status).toBe('stale')
      expect(start).not.toHaveBeenCalled()
      expect(doc.get(target)!.params!.prompt).toBe('空镜')
    } else {
      expect(applied.status).toBe('applied')
      expect(await done(applied.applied!.groupId!)).toMatchObject({ cached: 1, succeeded: 0 })
      expect(currentResult(doc.get(target)!)!.runId).toBe(job)
    }
    expect(submit).not.toHaveBeenCalled()
  })

  it('最后一次检查后只删连线，也必须在落笔前报告 stale', async () => {
    const { server, runs, doc, id, submit } = await fixture()
    const text = addNode(doc, 'plein/text', { params: { text: '前景' } })
    const target = addNode(doc, 'plein/image', { params: { prompt: '原文' } })
    const edge = connect(doc, [text, 'text'], [target, 'prompt'])!
    const plan = await server.plans.propose(id, 'local', {
      summary: '换词',
      edits: [{ id: target, params: { prompt: '新词' } }],
    })
    const start = vi.spyOn(runs, 'runImpact')
    const applied = await server.plans.apply(
      plan.id,
      'local',
      { scope: 'images' },
      {
        write: (fn) => {
          removeEdges(doc, [edge.id])
          return server.rooms.withDoc(id, fn)
        },
      },
    )
    expect(applied).toMatchObject({ status: 'stale', changed: ['canvas_changed'] })
    expect(doc.get(target)!.params!.prompt).toBe('原文')
    expect(start).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('首次生成按改后模型决定步骤和报价，批准前调价则不写画布', async () => {
    const { server, runs, doc, id, submit, done } = await fixture()
    const target = addNode(doc, 'plein/image', {
      params: { model: 'volc/ark:doubao-seedream-5-0-pro-260628', prompt: '山' },
    })
    const next = 'plein/mock:image'
    const pricing = vi
      .spyOn(runs, 'priceOf')
      .mockImplementation((model) => (model?.ref === next ? price : { amount: 1, currency: 'CNY' }))
    const plan = () =>
      server.plans.propose(id, 'local', {
        summary: '切换模型',
        edits: [{ id: target, params: { model: next } }],
      })
    expect((await plan()).estimate.images).toMatchObject({ calls: 1, cost: price })
    pricing.mockImplementation((model) => (model?.ref === next ? undefined : price))
    expect((await plan()).estimate.images).toMatchObject({
      calls: 1,
      cost: { amount: 0, unknown: 1 },
    })
    setParams(doc, target, { model: '' })
    const first = await plan()
    expect(first.steps).toMatchObject([{ nodeId: target, stage: 'image', calls: 1 }])
    pricing.mockReturnValue(price)
    const result = await server.plans.apply(
      first.id,
      'local',
      { scope: 'images' },
      { write: (fn) => server.rooms.withDoc(id, fn) },
    )
    expect(result.status).toBe('stale')
    expect(doc.get(target)!.params!.model).toBe('')
    expect(submit).not.toHaveBeenCalled()
    const updated = await plan()
    expect(updated.estimate.images).toMatchObject({ calls: 1, cost: price })
    const applied = await server.plans.apply(
      updated.id,
      'local',
      { scope: 'images' },
      {
        write: (fn) => server.rooms.withDoc(id, fn),
      },
    )
    expect(await done(applied.applied!.groupId!)).toMatchObject({ succeeded: 1 })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(doc.get(target)!.params!.model).toBe(next)
  })
})
