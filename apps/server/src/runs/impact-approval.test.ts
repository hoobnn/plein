import {
  connect,
  createElement,
  currentResult,
  removeResults,
  replaceInput,
  setParams,
  updateElement,
} from '@plein/doc'
import {
  type GroupRunStarted,
  type ImpactNode,
  type ImpactReport,
  selectedRuns,
} from '@plein/protocol'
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

afterEach(() => vi.restoreAllMocks())

async function fixture() {
  const { server } = await bootServer()
  mockSettings(server, {})
  const { id, doc } = await createCanvas(server)
  const { runs } = server
  const original = mockProvider.submit.bind(mockProvider)
  const submit = vi.spyOn(mockProvider, 'submit')
  const run = async (node: string) => {
    const job = runs.start(id, node, 'local')
    expect(await runs.wait(job)).toBe('succeeded')
    await until(() => !runs.isRunning(id, node))
  }
  const done = (group: string) => until(() => runs.groupState(group, 'local')?.summary)
  const path = `/api/canvases/${id}/impact`
  const report = async () => {
    submit.mockClear()
    const res = await request(server, path)
    expect(res.ok).toBe(true)
    return (await res.json()) as ImpactReport
  }
  const approve = async (nodes: ImpactNode[], reuseOnly = false) => {
    const body = {
      nodes: nodes.map((n) => n.nodeId),
      force: false,
      expect: selectedRuns(nodes).map(({ node, maxCalls }) => ({
        nodeId: node.nodeId,
        approval: node.approval,
        maxCalls: reuseOnly ? 0 : maxCalls,
      })),
    }
    const res = await request(server, path + '/run', { method: 'POST', body: JSON.stringify(body) })
    expect(res.status).toBe(202)
    const { groupId } = (await res.json()) as GroupRunStarted
    return done(groupId)
  }
  return { server, doc, id, runs, run, done, report, approve, submit, original }
}

describe('按确认过的影响运行', () => {
  it.each(['上下游', '只选下游', '上游等价资产', '仅允许沿用'])(
    '%s，按依赖计算可能调用的上限，实际输入相同仍可沿用',
    async (variation) => {
      const { doc, runs, run, report, approve, submit } = await fixture()
      const image = addNode(doc, 'plein/image', { params: { prompt: '甲', count: 1 } })
      const video = addNode(doc, 'plein/video', {
        nodeVersion: makeNode('plein/video')!.nodeVersion,
        params: { prompt: 'A', count: 4, mode: 'image' },
      })
      expect(connect(doc, [image, 'images'], [video, 'images'])).toBeTruthy()
      await run(image)
      setParams(doc, image, variation === '上游等价资产' ? { count: 2 } : { prompt: '乙' })
      await run(image)
      await run(video)
      setParams(doc, video, { prompt: 'B' })
      await run(video)
      vi.spyOn(runs, 'priceOf').mockReturnValue({ amount: 0.5, currency: 'CNY' })
      const preview = await report()
      expect(preview.summary).toMatchObject({
        cached: 1,
        pending: 4,
        cost: { amount: 2, currency: 'CNY', unknown: 0 },
      })
      const down = preview.nodes.find((n) => n.nodeId === video)!
      expect(down.upstream).toContain(image)
      expect(selectedRuns([down])[0]).toMatchObject({ reuse: true, maxCalls: 0 })
      const result = await approve(
        variation === '只选下游' ? [down] : preview.nodes,
        variation === '仅允许沿用',
      )
      const generated = variation === '上下游'
      expect(result).toMatchObject({
        cached: variation === '上游等价资产' ? 2 : 1,
        succeeded: generated ? 1 : 0,
        failed: 0,
      })
      expect(submit).toHaveBeenCalledTimes(generated ? 4 : 0)
      if (variation === '仅允许沿用') {
        expect(result.review).toBe(1)
        expect(currentResult(doc.get(video)!)!.id).toBe(down.current!.resultId)
      } else if (!generated) expect(currentResult(doc.get(video)!)!.id).toBe(down.cached!.resultId)
    },
  )

  it.each(['改输入', '删候选', '快照后删候选', '无关编辑', '未改动'])(
    '%s，不把确认过的零次调用转为付费生成',
    async (variation) => {
      const { doc, runs, run, report, approve, submit } = await fixture()
      const node = addNode(doc, 'plein/image', { params: { prompt: '甲' } })
      await run(node)
      setParams(doc, node, { prompt: '乙' })
      await run(node)
      const preview = await report()
      expect(preview.summary).toMatchObject({ cached: 1, pending: 0 })
      const drop = () =>
        removeResults(doc, [{ elementId: node, resultId: preview.nodes[0]!.cached!.resultId }])
      if (variation === '改输入') setParams(doc, node, { prompt: '丙' })
      if (variation === '删候选') expect(drop()).toBe(1)
      if (variation === '快照后删候选') {
        const insert = runs.store.insertBatchItems.bind(runs.store)
        vi.spyOn(runs.store, 'insertBatchItems').mockImplementationOnce((rows) => {
          insert(rows)
          expect(drop()).toBe(1)
        })
      }
      if (variation === '无关编辑') addNode(doc, 'plein/text', { params: { text: '笔记' } })
      const result = await approve(preview.nodes)
      if (variation === '未改动' || variation === '无关编辑')
        expect(result).toMatchObject({ cached: 1, failed: 0 })
      else expect(result).toMatchObject({ review: 1, cached: 0, succeeded: 0, failed: 0 })
      expect(submit).not.toHaveBeenCalled()
    },
  )

  it('已带确认单的批次丢失确认信息时，不降级为旧客户端直接执行', async () => {
    const { doc, runs, run, report, approve, submit } = await fixture()
    const node = addNode(doc, 'plein/image', { params: { prompt: '甲' } })
    await run(node)
    setParams(doc, node, { prompt: '乙' })
    const preview = await report()
    const insert = runs.store.insertBatchItems.bind(runs.store)
    vi.spyOn(runs.store, 'insertBatchItems').mockImplementationOnce((rows) => {
      insert(rows.map((row) => ({ ...row, input: null })))
    })
    expect(await approve(preview.nodes)).toMatchObject({ review: 1, succeeded: 0 })
    expect(submit).not.toHaveBeenCalled()
  })

  it('排队之后才调价也不提交', async () => {
    const { doc, runs, run, report, approve, submit } = await fixture()
    const node = addNode(doc, 'plein/image', { params: { prompt: '甲' } })
    await run(node)
    setParams(doc, node, { prompt: '乙' })
    const price = vi.spyOn(runs, 'priceOf').mockReturnValue({ currency: 'CNY', amount: 1 })
    const preview = await report()
    const insert = runs.store.insert.bind(runs.store)
    const queued = vi.spyOn(runs.store, 'insert').mockImplementationOnce((row) => {
      insert(row)
      price.mockReturnValue({ currency: 'CNY', amount: 2 })
    })
    expect(await approve(preview.nodes)).toMatchObject({ review: 1, succeeded: 0 })
    expect(queued).toHaveBeenCalledOnce()
    expect(submit).not.toHaveBeenCalled()
  })
})

describe('普通批次等待上游', () => {
  it('等待上游时原位替换未连线的绑定素材，重新确认后才能提交', async () => {
    const { id, doc, runs, submit, done, original } = await fixture()
    const assetId = 'a'.repeat(64)
    const media = createElement(doc, {
      kind: 'image',
      name: '配图',
      assetId,
      x: 0,
      y: 0,
      w: 50,
      h: 50,
    })
    const up = addNode(doc, 'plein/llm', { params: { prompt: '写文案' } })
    const target = addNode(doc, 'plein/image', {
      params: {
        prompt: '@配图 画一幅海报',
        [`referenceNameBinding:${encodeURIComponent('配图')}:${media}`]: {
          type: 'image',
          source: media,
          sourcePort: 'image',
          assetId,
        },
      },
    })
    expect(connect(doc, [up, 'text'], [target, 'prompt'])).toBeTruthy()
    submit.mockImplementationOnce(async (req, ctx) => {
      updateElement(doc, media, { assetId: 'b'.repeat(64) })
      return original(req, ctx)
    })
    const batch = runs.runFlow(id, target, 'local', { scope: 'upstream', force: false })
    const summary = await done(batch.groupId)
    const next = await runs.preview(id, target, 'local')
    expect(next.inputs.references).toMatchObject([{ assetId: 'b'.repeat(64) }])
    expect(summary).toMatchObject({ succeeded: 1, review: 1, failed: 0 })
    expect(submit).toHaveBeenCalledOnce()
  })

  it.each(['平台默认', '显式音色', '角色音色', '影响重跑', '修改方案'])(
    '%s，等待台词生成期间只允许沿用批准时的音色',
    async (variation) => {
      const { server, id, doc, runs, run, report, approve, submit, original, done } =
        await fixture()
      let voiceId = 'voiceA'
      const provider = mockProvider.id
      const entry = server.plugins.registry.providers.get(provider)!
      server.plugins.registry.providers.set(provider, {
        ...entry,
        def: { ...entry.def, defaultSpeechVoice: () => voiceId },
      })
      const up = addNode(doc, 'plein/llm', { params: { prompt: '一段台词' } })
      const voice = { provider, voiceId: 'chosen' }
      if (variation === '角色音色') addCharacter(doc, '林夏', { voice })
      const down = addNode(doc, 'plein/speech', {
        params: {
          text: variation === '角色音色' ? '@林夏 你好' : '你好',
          ...(variation === '显式音色' ? { voice } : {}),
        },
      })
      expect(connect(doc, [up, 'text'], [down, 'text'])).toBeTruthy()
      if (variation === '修改方案') {
        const plan = await server.plans.propose(id, 'local', {
          summary: '改台词和配音',
          edits: [
            { id: up, params: { prompt: '台词' } },
            { id: down, params: { text: '早安' } },
          ],
        })
        voiceId = 'voiceB'
        const applied = await server.plans.apply(
          plan.id,
          'local',
          { scope: 'full' },
          {
            write: (fn) => server.rooms.withDoc(id, fn),
          },
        )
        expect(applied).toMatchObject({ status: 'stale', changed: [down] })
        expect(submit).not.toHaveBeenCalled()
        return
      }
      if (variation === '影响重跑') {
        await run(up)
        await run(down)
        setParams(doc, up, { prompt: '新的台词' })
        setParams(doc, down, { text: '早上好' })
      }
      submit.mockImplementationOnce(async (req, ctx) => {
        voiceId = 'voiceB'
        return original(req, ctx)
      })
      const result =
        variation === '影响重跑'
          ? await approve((await report()).nodes)
          : await done(runs.runFlow(id, down, 'local', { scope: 'upstream', force: false }).groupId)
      const pinned = variation === '显式音色' || variation === '角色音色'
      expect(result).toMatchObject(
        pinned ? { succeeded: 2, failed: 0 } : { succeeded: 1, review: 1, failed: 0 },
      )
      expect(submit).toHaveBeenCalledTimes(pinned ? 2 : 1)
      if (pinned) expect(submit.mock.calls[1]![0].input).toMatchObject({ voice: 'chosen' })
    },
  )

  it.each(['改预设', '改已知文本', '同内容换线', '只等本批次出图'])(
    '%s，只有预计中的结果变化能继续提交',
    async (variation) => {
      const { id, doc, runs, submit, done, original } = await fixture()
      const weather = (template: string) => ({
        weather: { id: 'weather', title: '天气', template },
      })
      const source = addNode(doc, 'plein/image', { params: { prompt: '上游' } })
      const text = addNode(doc, 'plein/text', { params: { text: '最初文案' } })
      const replacement = addNode(doc, 'plein/text', { params: { text: '最初文案' } })
      const down = addNode(doc, 'plein/image', {
        params: { prompt: '镜头', creative: weather('晴天') },
      })
      expect(connect(doc, [source, 'images'], [down, 'references'])).toBeTruthy()
      const edge = connect(doc, [text, 'text'], [down, 'prompt'])!
      submit.mockImplementationOnce(async (req, ctx) => {
        if (variation === '改预设') setParams(doc, down, { creative: weather('暴雨') })
        if (variation === '改已知文本') setParams(doc, text, { text: '后来改动' })
        if (variation === '同内容换线')
          expect(replaceInput(doc, edge.id, [replacement, 'text'])).toBe(true)
        return original(req, ctx)
      })
      const group = runs.runFlow(id, down, 'local', { scope: 'upstream', force: false })
      const result = await done(group.groupId)
      const valid = variation === '只等本批次出图'
      expect(result).toMatchObject(
        valid ? { succeeded: 2, failed: 0 } : { succeeded: 1, review: 1, failed: 0 },
      )
      expect(submit).toHaveBeenCalledTimes(valid ? 2 : 1)
      expect(runs.store.batchItem(group.groupId, down)?.outcome).toBe(
        valid ? 'succeeded' : 'review',
      )
    },
  )
})
