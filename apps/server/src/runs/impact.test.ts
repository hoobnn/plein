import { expandedNodes, expandShots, syncExpanded, type ShotSource } from '@plein/capabilities'
import {
  addResults,
  connect,
  createElement,
  currentResult,
  type PleinDoc,
  recordCreativeReview,
  removeEdges,
  setParams,
} from '@plein/doc'
import { SEQUENCE_TYPE, type SequenceClip, type Shot, STORYBOARD_TYPE } from '@plein/nodes'
import type { GroupRunStarted, ImpactDecision, ImpactReport, StaleNodes } from '@plein/protocol'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vite-plus/test'
import type { Server } from '../app'
import { assets } from '../storage/schema'
import {
  addNode,
  bootServer,
  makeNode,
  createCanvas,
  mockSettings,
  request,
  until,
} from '../testing'

const make = makeNode

const shot = (no: number): Shot => ({
  id: `shot_${no}`,
  no,
  duration: 4,
  shotSize: '中景',
  description: `第 ${no} 镜`,
  characters: ['林夏'],
  emotion: '',
  lighting: '',
  sfx: '',
  dialogue: [{ character: '旁白', line: `第 ${no} 句台词` }],
  imagePrompt: `第 ${no} 镜画面`,
  motionPrompt: '缓慢推近',
})

const sourceOf = (doc: PleinDoc, id: string) => doc.get(id)?.params?.source as ShotSource

/** 六镜头项目：角色卡带参考图，分镜展开成图 → 视频 + 配音，接进序列，全部跑出结果 */
async function sixShots() {
  const { server } = await bootServer()
  mockSettings(server, {})
  const { id: canvas, doc } = await createCanvas(server)
  const hero = addNode(doc, 'plein/character', {
    name: '林夏',
    params: { description: '短发，白衬衫' },
  })
  const portrait = createElement(doc, {
    kind: 'image',
    assetId: 'a'.repeat(64),
    x: 0,
    y: -300,
    w: 10,
    h: 10,
  })
  connect(doc, [portrait, 'image'], [hero, 'references'])
  const seq = addNode(doc, SEQUENCE_TYPE, { name: '序列', x: 3000 })
  const board = addNode(doc, STORYBOARD_TYPE, {
    name: '分镜',
    params: { shots: [1, 2, 3, 4, 5, 6].map(shot) },
    x: -800,
  })
  const ids = [1, 2, 3, 4, 5, 6].map((n) => `shot_${n}`)
  expandShots(doc, board, ids, make)
  const byShot = (n: number, role: ShotSource['role']) =>
    expandedNodes(doc, board)
      .get(`shot_${n}`)!
      .find((el) => sourceOf(doc, el.id).role === role)!.id
  const all = (role: ShotSource['role']) => [1, 2, 3, 4, 5, 6].map((n) => byShot(n, role))
  for (const role of ['image', 'video', 'speech'] as const)
    for (const node of all(role)) {
      const run = server.runs.start(canvas, node, 'local')
      expect(await server.runs.wait(run)).toBe('succeeded')
    }
  return { server, canvas, doc, board, seq, hero, portrait, byShot, all }
}

const report = async (server: Server, canvas: string) => {
  const res = await request(server, `/api/canvases/${canvas}/impact`)
  expect(res.status).toBe(200)
  return (await res.json()) as ImpactReport
}

async function runImpact(server: Server, canvas: string, nodes: string[]) {
  const res = await request(server, `/api/canvases/${canvas}/impact/run`, {
    method: 'POST',
    body: JSON.stringify({ nodes }),
  })
  expect(res.status).toBe(202)
  const { groupId } = (await res.json()) as GroupRunStarted
  for (;;) {
    const g = server.runs.groupState(groupId, 'local')!
    if (g.status !== 'running') return g.summary!
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** 每个节点当前采用的结果 */
const adopted = (doc: PleinDoc, ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, currentResult(doc.get(id)!)?.id]))

describe('影响分析与局部返工', () => {
  it('已判废的匹配候选不再出现在查看影响里，重新生成也不沿用它', async () => {
    const { server } = await bootServer()
    mockSettings(server, {})
    const { id, doc } = await createCanvas(server)
    const node = addNode(doc, 'plein/image')
    for (const prompt of ['原图', '匹配候选']) {
      setParams(doc, node, { prompt })
      expect(await server.runs.wait(server.runs.start(id, node, 'local'))).toBe('succeeded')
      await until(() => !server.runs.isRunning(id, node))
    }
    const candidate = doc.get(node)!.results![0]!
    if (candidate.value.type !== 'image') throw new Error('缺少图片候选')
    expect((await report(server, id)).nodes[0]?.cached?.resultId).toBe(candidate.id)
    expect(
      recordCreativeReview(doc, node, {
        target: { kind: 'image', assetId: candidate.value.assetId, resultId: candidate.id },
        status: 'rejected',
      }),
    ).toBe(true)
    expect((await report(server, id)).summary.cached).toBe(0)
    expect(await runImpact(server, id, [node])).toMatchObject({ cached: 0, succeeded: 1 })
    expect(currentResult(doc.get(node)!)!.id).not.toBe(candidate.id)
  })

  it.each([201, 500])(
    '%i 条保留外加已撤销记录，最旧有效决定在预览和执行时都生效',
    async (count) => {
      const { server } = await bootServer()
      mockSettings(server, {})
      const { id, doc } = await createCanvas(server)
      const first = addNode(doc, 'plein/image', { params: { prompt: '原图' } })
      const original = server.runs.start(id, first, 'local')
      expect(await server.runs.wait(original)).toBe('succeeded')
      await until(() => !server.runs.isRunning(id, first))
      const image = currentResult(doc.get(first)!)!
      const params = { prompt: '改过' }
      setParams(doc, first, params)
      const ids = [first]
      doc.ydoc.transact(() => {
        for (let n = 1; n < count; n++) {
          const nodeId = addNode(doc, 'plein/image', { params })
          addResults(doc, nodeId, [{ ...image, id: `result-${n}` }])
          ids.push(nodeId)
        }
      })
      const { inputHash } = await server.runs.preview(id, first, 'local')
      const keep = (nodes: string[]) =>
        request(server, `/api/canvases/${id}/impact/keep`, {
          method: 'POST',
          body: JSON.stringify({ nodes: nodes.map((nodeId) => ({ nodeId, inputHash })) }),
        })
      const kept = await keep(ids)
      expect(kept.status).toBe(201)
      const [oldest] = (await kept.json()) as ImpactDecision[]
      const [latest] = (await (await keep([first])).json()) as ImpactDecision[]
      expect(server.runs.store.activeDecision(id, first)?.id).toBe(latest!.id)
      expect(server.runs.store.revokeDecision(id, latest!.id)).toBe(true)
      const r = await report(server, id)
      expect(r.summary.kept).toBe(count)
      expect(r.decisions).toHaveLength(20)
      expect(r.nodes.find((n) => n.nodeId === first)?.kept?.id).toBe(oldest!.id)
      expect((await server.runs.staleNodes(id, 'local')).kept).toHaveLength(count)
      const { groupId } = server.runs.runFlow(id, first, 'local', {
        scope: 'upstream',
        force: false,
      })
      await until(() => server.runs.groupState(groupId, 'local')?.status === 'done')
      expect(server.runs.groupState(groupId, 'local')?.summary).toMatchObject({
        cached: 1,
        succeeded: 0,
      })
      expect(server.runs.store.recent(id, 10).map((row) => row.id)).toEqual([original])
    },
    30_000,
  )

  it('六镜头改第三镜头：只跑勾选的分支，其余镜头的结果、配音和剪辑参数不变', async () => {
    const { server, canvas, doc, board, seq, byShot, all } = await sixShots()
    const others = [1, 2, 4, 5, 6].flatMap((n) => [
      byShot(n, 'image'),
      byShot(n, 'video'),
      byShot(n, 'speech'),
    ])
    const before = adopted(doc, [...others, byShot(3, 'video')])
    const clips = structuredClone(doc.get(seq)!.params!.clips) as SequenceClip[]
    expect(clips).toHaveLength(6)

    // 没改动时没有受影响的节点
    expect((await report(server, canvas)).nodes).toEqual([])

    // 分镜表里改第三镜头的台词和画面：还没同步时只提示看差异
    const shots = doc.get(board)!.params!.shots as Shot[]
    setParams(doc, board, {
      shots: shots.map((s) =>
        s.no === 3
          ? {
              ...s,
              imagePrompt: '第 3 镜画面：雨夜',
              dialogue: [{ character: '旁白', line: '改过的台词' }],
              edited: true,
            }
          : s,
      ),
    })
    let r = await report(server, canvas)
    expect(r.plan).toEqual([{ storyboard: board, shot: 'shot_3', no: 3, fields: 2 }])
    expect(r.nodes.map((n) => [n.nodeId, n.suggest])).toEqual([
      [byShot(3, 'image'), 'sync'],
      [byShot(3, 'video'), 'keep'],
      [byShot(3, 'speech'), 'sync'],
    ])

    // 按同步合同写进节点后：配音建议重做，镜头图提示词变了也建议重做，视频是间接的、建议保留
    syncExpanded(doc, board, ['shot_3'], 'unmodified')
    r = await report(server, canvas)
    expect(r.plan).toEqual([])
    const view = r.nodes.map((n) => ({
      id: n.nodeId,
      shot: n.shot?.id,
      impact: n.impact,
      suggest: n.suggest,
      causes: n.causes.map((c) => c.kind),
    }))
    expect(view).toEqual([
      {
        id: byShot(3, 'image'),
        shot: 'shot_3',
        impact: 'direct',
        suggest: 'rerun',
        causes: ['prompt'],
      },
      {
        id: byShot(3, 'video'),
        shot: 'shot_3',
        impact: 'indirect',
        suggest: 'keep',
        causes: ['input'],
      },
      {
        id: byShot(3, 'speech'),
        shot: 'shot_3',
        impact: 'direct',
        suggest: 'rerun',
        causes: ['prompt'],
      },
    ])
    expect(r.nodes.find((n) => n.nodeId === byShot(3, 'speech'))!.causes[0]!.label).toBe('台词改了')
    // mock 模型没配价格：待执行两个，费用未知
    expect(r.summary).toMatchObject({ direct: 2, indirect: 1, cached: 0, pending: 2, kept: 0 })
    expect(r.summary.cost).toEqual({ amount: 0, unknown: 2 })

    // 只勾选配音和镜头图：视频不跑
    const summary = await runImpact(server, canvas, [byShot(3, 'speech'), byShot(3, 'image')])
    expect(summary).toMatchObject({ succeeded: 2, cached: 0, failed: 0 })
    expect(adopted(doc, [...others, byShot(3, 'video')])).toEqual(before)
    expect(doc.get(seq)!.params!.clips).toEqual(clips)
    expect(doc.get(byShot(3, 'image'))!.results).toHaveLength(2)
    // 新配音的字幕跟着新台词
    const speech = currentResult(doc.get(byShot(3, 'speech'))!)!.value
    expect(speech).toMatchObject({ type: 'audio', caption: '改过的台词' })

    // 视频现在直接过期（首帧换了）：用户选择保留，决定持久、可查，但不改缓存
    r = await report(server, canvas)
    const video = r.nodes.find((n) => n.nodeId === byShot(3, 'video'))!
    expect(video).toMatchObject({ impact: 'direct', suggest: 'rerun' })
    expect(
      (
        await request(server, `/api/canvases/${canvas}/impact/keep`, {
          method: 'POST',
          body: JSON.stringify({ nodes: [{ nodeId: video.nodeId, inputHash: 'stale' }] }),
        })
      ).status,
    ).toBe(409)
    const kept = await request(server, `/api/canvases/${canvas}/impact/keep`, {
      method: 'POST',
      body: JSON.stringify({
        nodes: [{ nodeId: video.nodeId, inputHash: video.inputHash }],
        note: '先用旧视频',
      }),
    })
    expect(kept.status).toBe(201)
    const [decision] = (await kept.json()) as ImpactDecision[]
    expect(decision).toMatchObject({ nodeId: video.nodeId, note: '先用旧视频' })
    expect(decision!.causes.map((c) => c.kind)).toEqual(['input'])
    r = await report(server, canvas)
    expect(r.nodes.find((n) => n.nodeId === video.nodeId)!.kept?.id).toBe(decision!.id)
    expect(r.summary.kept).toBe(1)
    expect(r.decisions[0]!.id).toBe(decision!.id)
    const stale = (await (
      await request(server, `/api/canvases/${canvas}/stale`)
    ).json()) as StaleNodes
    expect(stale.stale).toContain(video.nodeId)
    expect(stale.kept).toEqual([video.nodeId])
    // 整组 / 运行到此处不花钱重跑已保留的结果
    const videoResults = doc.get(video.nodeId)!.results!.length
    const flow = await request(server, `/api/canvases/${canvas}/nodes/${video.nodeId}/run-flow`, {
      method: 'POST',
      body: JSON.stringify({ scope: 'upstream' }),
    })
    const { groupId } = (await flow.json()) as GroupRunStarted
    const flowSummary = await until(() => {
      const g = server.runs.groupState(groupId, 'local')!
      return g.status !== 'running' && g.summary
    })
    expect(flowSummary.succeeded).toBe(0)
    expect(doc.get(video.nodeId)!.results).toHaveLength(videoResults)

    // 撤销画面修改：新候选还在，重做时直接改用按原输入生成的旧候选，不调用平台
    const img = byShot(3, 'image')
    const oldImage = doc.get(img)!.results!.at(-1)!.id
    setParams(doc, img, { prompt: String(doc.get(img)!.params!.prompt).replace('：雨夜', '') })
    r = await report(server, canvas)
    expect(r.nodes.find((n) => n.nodeId === img)!.cached).toEqual({ resultId: oldImage })
    expect(r.summary.cached).toBe(1)
    expect(await runImpact(server, canvas, [img])).toMatchObject({ succeeded: 0, cached: 1 })
    expect(currentResult(doc.get(img)!)!.id).toBe(oldImage)
    expect(doc.get(img)!.results).toHaveLength(2)

    // 撤销保留：记录留着，标为已撤销
    const del = () =>
      request(server, `/api/canvases/${canvas}/impact/keep/${decision!.id}`, { method: 'DELETE' })
    expect((await del()).status).toBe(204)
    expect((await del()).status).toBe(404)
    r = await report(server, canvas)
    expect(r.decisions[0]!.revokedAt).toBeGreaterThan(0)
    expect(all('video')).toHaveLength(6)
  }, 30_000)

  it('角色参考图换了：引用它的镜头图建议审查，原视频保留；换视频候选后检查序列入出点', async () => {
    const { server, canvas, doc, seq, portrait, byShot } = await sixShots()
    // 换一张参考图
    const next = createElement(doc, {
      kind: 'image',
      assetId: 'b'.repeat(64),
      x: 0,
      y: -600,
      w: 10,
      h: 10,
    })
    const hero = [...doc.edges()].find((e) => e.from[0] === portrait)!.to[0]
    removeEdges(
      doc,
      [...doc.edges()].filter((e) => e.from[0] === portrait).map((e) => e.id),
    )
    connect(doc, [next, 'image'], [hero, 'references'])
    const r = await report(server, canvas)
    const images = r.nodes.filter((n) => n.shot?.role === 'image')
    expect(images).toHaveLength(6)
    for (const n of images) {
      expect(n).toMatchObject({ impact: 'direct', suggest: 'review' })
      expect(n.causes).toEqual([{ kind: 'reference', key: hero, label: '「林夏」的参考图换了' }])
    }
    const videos = r.nodes.filter((n) => n.shot?.role === 'video')
    expect(videos.every((n) => n.impact === 'indirect' && n.suggest === 'keep')).toBe(true)
    expect(r.nodes.some((n) => n.shot?.role === 'speech')).toBe(false)
    expect(r.summary.pending).toBe(0)

    // 第三镜头的视频再生成一个候选并采用：序列的来源跟着换，原入出点保留，越界给出提示
    const video = byShot(3, 'video')
    const run = server.runs.start(canvas, video, 'local')
    expect(await server.runs.wait(run)).toBe('succeeded')
    const clips = (doc.get(seq)!.params!.clips as SequenceClip[]).map((c) =>
      c.source === video ? { ...c, in: 0.5, out: 50 } : c,
    )
    setParams(doc, seq, { clips })
    const asset = (currentResult(doc.get(video)!)!.value as { assetId: string }).assetId
    server.db.update(assets).set({ duration: 4 }).where(eq(assets.id, asset)).run()
    const issues = (await report(server, canvas)).sequence.filter((i) => i.source === video)
    expect(issues).toContainEqual({
      sequenceId: seq,
      source: video,
      shotId: 'shot_3',
      kind: 'out_of_range',
      message: '出点 50 秒超出素材时长 4 秒，只播到素材结尾',
    })
    expect(
      (doc.get(seq)!.params!.clips as SequenceClip[]).find((c) => c.source === video),
    ).toMatchObject({
      in: 0.5,
      out: 50,
    })
  }, 30_000)
})
