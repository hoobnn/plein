import type { Engine } from '@plein/canvas-core'
import {
  addResults,
  type CanvasElement,
  connect,
  createDoc,
  createElement,
  deleteElements,
  inputEdges,
  removeEdges,
  setParam,
  updateElement,
} from '@plein/doc'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { api } from '../api/client'
import { nearestAspect } from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { box } from '@plein/doc/testing'
import {
  continueParams,
  continueShot,
  continuesFromOf,
  continueStale,
  refreshContinue,
} from './continueShot'
import { type NodeInfo, upstreams, validate } from './nodes'

const ASPECTS = ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']

const video = {
  type: 'plein/video',
  version: 2,
  title: '生成视频',
  capability: 'video.generate',
  executable: true,
  defaults: { mode: 'text', prompt: '', duration: 5, aspectRatio: '16:9', continuesFrom: null },
  paramsSchema: {
    properties: {
      model: { type: 'string', widget: 'model' },
      mode: { type: 'string', widget: 'videoMode' },
      prompt: { type: 'string', widget: 'textarea' },
      duration: { type: 'integer' },
      aspectRatio: { type: 'string', enum: ASPECTS },
      continuesFrom: { widget: 'hidden' },
    },
  },
  inputs: [
    { id: 'prompt', label: '提示词', type: 'text', multiple: true },
    { id: 'images', label: '图片', type: 'image', multiple: true },
  ],
  outputs: [
    { id: 'video', label: '视频', type: 'video' },
    { id: 'lastFrame', label: '尾帧', type: 'image' },
  ],
} as unknown as NodeInfo

const el = (over: Partial<CanvasElement>) =>
  ({ id: 'v', kind: 'video', x: 0, y: 0, w: 480, h: 270, ...over }) as CanvasElement

describe('取帧续镜', () => {
  it('画幅取最接近画面的那个，不选「智能」', () => {
    expect(nearestAspect(ASPECTS, 1920, 1080)).toBe('16:9')
    expect(nearestAspect(ASPECTS, 720, 1280)).toBe('9:16')
    expect(nearestAspect(ASPECTS, 1000, 990)).toBe('1:1')
    expect(nearestAspect(ASPECTS, undefined, 100)).toBeUndefined()
  })

  it('父镜头是同类视频节点：沿用模型、时长、画幅，提示词留空，改成图生视频', () => {
    const parent = el({
      kind: 'node',
      nodeType: 'plein/video',
      params: { model: 'ark/seedance', prompt: '她回头', duration: 8, aspectRatio: '9:16' },
    })
    const from = { elementId: 'v', assetId: 'a1', last: true, frameAssetId: 'f1' }
    const p = continueParams(video, parent, from)
    expect(p).toMatchObject({
      model: 'ark/seedance',
      duration: 8,
      aspectRatio: '9:16',
      mode: 'image',
      prompt: '',
      continuesFrom: from,
    })
  })

  it('父镜头是导入的视频：按取出的画面比例挑画幅', () => {
    const p = continueParams(
      video,
      el({}),
      { elementId: 'v', assetId: 'a1', at: 2 },
      {
        width: 1080,
        height: 1920,
      },
    )
    expect(p.aspectRatio).toBe('9:16')
    expect(p.duration).toBe(5)
  })

  it('父镜头换了视频、首帧还是旧画面时算旧；连的是尾帧输出时不算', () => {
    const doc = createDoc()
    const engine = { doc } as unknown as Engine
    const parent = createElement(doc, { kind: 'video', assetId: 'a1', x: 0, y: 0, w: 480, h: 270 })
    const frame = createElement(doc, { kind: 'image', assetId: 'f1', x: 520, y: 0, w: 480, h: 270 })
    const next = createElement(doc, {
      kind: 'node',
      nodeType: 'plein/video',
      x: 1040,
      y: 0,
      w: 480,
      h: 270,
      ports: {
        inputs: [{ id: 'images', label: '图片', type: 'image', multiple: true }],
        outputs: [],
      },
      params: {
        continuesFrom: { elementId: parent, assetId: 'a1', last: true, frameAssetId: 'f1' },
      },
    })
    connect(doc, [frame, 'image'], [next, 'images'])
    expect(continuesFromOf(doc.get(next))?.elementId).toBe(parent)
    expect(continueStale(engine, next)).toBe(false)
    doc.ydoc.transact(() => doc.mutable(parent)!.set('assetId', 'a2'))
    expect(continueStale(engine, next)).toBe(true)
  })
})

vi.mock('../api/client', () => ({ api: { mediaDerive: vi.fn() } }))
afterEach(() => vi.resetAllMocks())

function pendingFrame() {
  let resolve!: (result: Awaited<ReturnType<typeof api.mediaDerive>>) => void
  vi.mocked(api.mediaDerive).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      }),
  )
  return () =>
    resolve({
      assets: [{ id: 'new-frame', name: 'frame.png', width: 320, height: 180 }],
      params: { at: 4 },
    } as unknown as Awaited<ReturnType<typeof api.mediaDerive>>)
}

function continuation() {
  const doc = createDoc()
  const engine = { doc } as unknown as Engine
  const parent = createElement(doc, {
    kind: 'video',
    assetId: 'video-new',
    x: 0,
    y: 0,
    w: 480,
    h: 270,
  })
  const frame = createElement(doc, {
    kind: 'image',
    assetId: 'frame-old',
    x: 520,
    y: 0,
    w: 480,
    h: 270,
  })
  const from = { elementId: parent, assetId: 'video-old', last: true, frameAssetId: 'frame-old' }
  const next = createElement(doc, {
    kind: 'node',
    nodeType: 'plein/video',
    x: 1040,
    y: 0,
    w: 480,
    h: 270,
    ports: {
      inputs: [{ id: 'images', label: '图片', type: 'image', multiple: true }],
      outputs: [],
    },
    params: { continuesFrom: from, prompt: '继续走' },
  })
  const edge = connect(doc, [frame, 'image'], [next, 'images'])
  doc.undo.clear()
  return { doc, engine, parent, frame, next, edge, from }
}

describe('续镜异步取帧的保存边界', () => {
  it('校验将保存的接续帧补在首位，同资产只计一次，额外图片仍计入模式上限', () => {
    const { doc, engine, frame, next, edge, parent } = continuation()
    updateElement(doc, parent, { assetId: 'video-old' })
    setParam(doc, next, 'model', 'mock:video')
    setParam(doc, next, 'mode', 'image')
    setParam(doc, next, 'prompt', '')
    const catalog = {
      nodes: [video],
      providers: [
        {
          id: 'mock',
          enabled: true,
          configured: true,
          models: [
            {
              id: 'video',
              title: '视频',
              capabilities: ['video.generate'],
              limits: { optionalVideoPrompt: true },
            },
          ],
        },
      ],
    } as unknown as Catalog
    const check = () =>
      validate(video, doc.get(next)!, upstreams(engine, next, catalog), catalog, doc)
    expect(check()).toBeNull()
    removeEdges(doc, [edge!.id])
    expect(check()).toBeNull()
    expect(inputEdges(doc, next)).toHaveLength(0)
    const tailSource = createElement(doc, {
      kind: 'node',
      nodeType: 'plein/video',
      x: 0,
      y: 0,
      w: 200,
      h: 100,
      ports: { inputs: [], outputs: video.outputs },
    })
    addResults(doc, tailSource, [
      { id: 'v', runId: 'run', port: 'video', at: 1, value: { type: 'video', assetId: 'v' } },
      { id: 'f', runId: 'run', port: 'lastFrame', at: 1, value: { type: 'image', assetId: 'f' } },
    ])
    const saved = continuesFromOf(doc.get(next))
    setParam(doc, next, 'continuesFrom', { elementId: tailSource, assetId: 'v', last: true })
    expect(check()).toBeNull()
    setParam(doc, next, 'continuesFrom', {
      elementId: tailSource,
      assetId: 'old-video',
      last: true,
      frameAssetId: 'old-tail',
    })
    const tail = connect(doc, [tailSource, 'lastFrame'], [next, 'images'])
    expect(check()).toBeNull()
    removeEdges(doc, [tail!.id])
    setParam(doc, next, 'continuesFrom', saved)
    const copy = createElement(doc, box({ assetId: 'frame-old' }))
    connect(doc, [frame, 'image'], [next, 'images'])
    connect(doc, [copy, 'image'], [next, 'images'])
    expect(check()).toBeNull()
    updateElement(doc, copy, { assetId: 'another-frame' })
    expect(check()).toContain('首帧')
    setParam(doc, next, 'mode', 'frames')
    expect(check()).toBeNull()
    doc.destroy()
  })

  it('只有连线丢失时，换帧会接回唯一原图，连线、来路和首帧可一起撤销', async () => {
    const { doc, engine, frame, next, edge, from } = continuation()
    removeEdges(doc, [edge!.id])
    const finish = pendingFrame()
    const run = refreshContinue(engine, next)
    finish()
    await run
    expect(inputEdges(doc, next, 'images').map((e) => e.from)).toEqual([[frame, 'image']])
    expect(doc.get(frame)?.assetId).toBe('new-frame')
    expect(continuesFromOf(doc.get(next))?.frameAssetId).toBe('new-frame')
    doc.undo.undo()
    expect(inputEdges(doc, next)).toHaveLength(0)
    expect(doc.get(frame)?.assetId).toBe('frame-old')
    expect(continuesFromOf(doc.get(next))).toEqual(from)
    doc.destroy()
  })

  it('换帧接回首帧时不覆盖已有的尾帧，顺序也与实际输入一致', async () => {
    const { doc, engine, frame, next, edge } = continuation()
    removeEdges(doc, [edge!.id])
    const tail = createElement(doc, box({ assetId: 'tail' }))
    connect(doc, [tail, 'image'], [next, 'images'])
    setParam(doc, next, 'mode', 'image')
    await expect(refreshContinue(engine, next)).rejects.toThrow('已连入其他图片')
    expect(api.mediaDerive).not.toHaveBeenCalled()
    setParam(doc, next, 'mode', 'frames')
    const finish = pendingFrame()
    const run = refreshContinue(engine, next)
    finish()
    await run
    expect(inputEdges(doc, next, 'images').map((e) => e.from[0])).toEqual([frame, tail])
    expect(doc.get(tail)?.assetId).toBe('tail')
    doc.destroy()
  })

  it('断线时不猜同素材副本，指定连线后只替换选中的那张', async () => {
    const { doc, engine, frame, next, edge } = continuation()
    removeEdges(doc, [edge!.id])
    const copy = createElement(doc, box({ assetId: 'frame-old' }))
    await expect(refreshContinue(engine, next)).rejects.toThrow('多张同素材')
    expect(api.mediaDerive).not.toHaveBeenCalled()
    connect(doc, [copy, 'image'], [next, 'images'])
    const finish = pendingFrame()
    const run = refreshContinue(engine, next)
    finish()
    await run
    expect(doc.get(frame)?.assetId).toBe('frame-old')
    expect(doc.get(copy)?.assetId).toBe('new-frame')
    doc.destroy()
  })

  it.each(['新增副本', '手动连线', '锁定原图'])('断线换帧期间%s，不覆盖后来编辑', async (edit) => {
    const { doc, engine, frame, next, edge, from } = continuation()
    removeEdges(doc, [edge!.id])
    const finish = pendingFrame()
    const run = refreshContinue(engine, next)
    if (edit === '新增副本') createElement(doc, box({ assetId: 'frame-old' }))
    if (edit === '手动连线') connect(doc, [frame, 'image'], [next, 'images'])
    if (edit === '锁定原图') updateElement(doc, frame, { locked: true })
    const before = inputEdges(doc, next)
    finish()
    await expect(run).rejects.toThrow()
    expect(inputEdges(doc, next)).toEqual(before)
    expect(doc.get(frame)?.assetId).toBe('frame-old')
    expect(continuesFromOf(doc.get(next))).toEqual(from)
    doc.destroy()
  })

  it('创建续镜时父视频改变，拒绝接出旧画面且不创建节点', async () => {
    const { doc, engine, parent } = continuation()
    const finish = pendingFrame()
    const before = [...doc.elements()].length
    const run = continueShot(engine, { nodes: [video] } as never, parent, { last: true })
    updateElement(doc, parent, { assetId: 'video-later' })
    finish()
    await expect(run).rejects.toThrow('视频已经更换')
    expect([...doc.elements()]).toHaveLength(before)
    doc.destroy()
  })

  it('创建续镜期间锁定父视频，拒绝迟到结果且不创建节点', async () => {
    const { doc, engine, parent } = continuation()
    const finish = pendingFrame()
    const before = [...doc.elements()].length
    const run = continueShot(engine, { nodes: [video] } as never, parent, { last: true })
    updateElement(doc, parent, { locked: true })
    const steps = doc.undo.undoStack.length
    finish()
    await expect(run).rejects.toThrow('视频已锁定')
    expect([...doc.elements()]).toHaveLength(before)
    expect(doc.undo.undoStack).toHaveLength(steps)
    doc.destroy()
  })

  it.each(['视频', '首帧', '连线', '来路', '删除', '只读'] as const)(
    '更新首帧期间修改%s，拒绝旧结果且不留下部分写入',
    async (kind) => {
      const { doc, engine, parent, frame, next, edge } = continuation()
      const finish = pendingFrame()
      const run = refreshContinue(engine, next)
      if (kind === '视频') updateElement(doc, parent, { assetId: 'video-later' })
      if (kind === '首帧') updateElement(doc, frame, { assetId: 'manual-frame' })
      if (kind === '连线') removeEdges(doc, [edge!.id])
      if (kind === '来路') setParam(doc, next, 'continuesFrom', null)
      if (kind === '删除') doc.elementMaps.delete(next)
      if (kind === '只读') doc.readOnly = true
      const before = [...doc.elements()]
      const undoSteps = doc.undo.undoStack.length
      finish()
      await expect(run).rejects.toThrow()
      expect([...doc.elements()]).toEqual(before)
      expect(doc.undo.undoStack).toHaveLength(undoSteps)
      doc.destroy()
    },
  )

  it('首帧图片被删除后拒绝换成新画面：来路不变，也不留下没人用的帧', async () => {
    const { doc, engine, frame, next } = continuation()
    deleteElements(doc, [frame])
    const before = continuesFromOf(doc.get(next))
    await expect(refreshContinue(engine, next)).rejects.toThrow('首帧图片已经断开了')
    expect(continuesFromOf(doc.get(next))).toEqual(before)
    expect(api.mediaDerive).not.toHaveBeenCalled()
    doc.destroy()
  })

  it('提示词和位置编辑不影响更新；首帧与来路一起保存并可以单步撤销', async () => {
    const { doc, engine, frame, next, from } = continuation()
    const finish = pendingFrame()
    const run = refreshContinue(engine, next)
    setParam(doc, next, 'prompt', '新提示词')
    updateElement(doc, frame, { x: 600 })
    finish()
    await run
    expect(doc.get(frame)).toMatchObject({ assetId: 'new-frame', x: 600 })
    expect(doc.get(next)?.params).toMatchObject({
      prompt: '新提示词',
      continuesFrom: { assetId: 'video-new', frameAssetId: 'new-frame', at: 4 },
    })
    doc.undo.undo()
    expect(doc.get(frame)).toMatchObject({ assetId: 'frame-old', x: 600 })
    expect(doc.get(next)?.params).toMatchObject({ prompt: '新提示词', continuesFrom: from })
    doc.destroy()
  })
})

describe('取帧请求取消的最终写入保护', () => {
  it.each(['create', 'refresh'] as const)('%s 即使传输迟到返回也不写入取消结果', async (kind) => {
    const { doc, engine, parent, next } = continuation()
    const finish = pendingFrame()
    const controller = new AbortController()
    const before = [...doc.elements()]
    const undo = doc.undo.undoStack.length
    const operation =
      kind === 'create'
        ? continueShot(
            engine,
            { nodes: [video] } as never,
            parent,
            { last: true },
            { signal: controller.signal },
          )
        : refreshContinue(engine, next, controller.signal)
    controller.abort()
    finish()
    await expect(operation).rejects.toMatchObject({ name: 'AbortError' })
    expect([...doc.elements()]).toEqual(before)
    expect(doc.undo.undoStack).toHaveLength(undo)
    doc.destroy()
  })
})

it.each([
  { width: 320, height: 180, aspect: '16:9' },
  { width: 180, height: 320, aspect: '9:16' },
])(
  '两份 $aspect 续镜在文档通知前完成，避让并保留各自参考和单步撤销',
  async ({ width, height, aspect }) => {
    const doc = createDoc(undefined, { schedule: () => {} })
    const engine = { doc } as Engine
    const sources = [0, 1].map((i) =>
      createElement(doc, {
        kind: 'video',
        assetId: `video-${i}`,
        name: `镜头 ${i}`,
        x: 300,
        y: 200 + i * 360,
        w: 240,
        h: 180,
      }),
    )
    doc.flush()
    doc.undo.clear()
    const pending: Array<() => void> = []
    vi.mocked(api.mediaDerive).mockImplementation(
      (request) =>
        new Promise((resolve) => {
          pending.push(() =>
            resolve({
              assets: [
                {
                  id: `frame-${request.assetId}`,
                  kind: 'image',
                  name: `${request.assetId}.png`,
                  width,
                  height,
                },
              ],
              params: { at: 4 },
            } as never),
          )
        }),
    )
    const operations = sources.map((id) =>
      continueShot(engine, { nodes: [video] } as never, id, { last: true }, { focus: false }),
    )
    pending.forEach((finish) => finish())
    const nodes = await Promise.all(operations)
    const elements = [...doc.elements()]
    for (let i = 0; i < elements.length; i++)
      for (let j = i + 1; j < elements.length; j++) {
        const a = doc.worldRect(elements[i]!.id)!,
          b = doc.worldRect(elements[j]!.id)!
        expect(a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y).toBe(false)
      }
    for (const [i, id] of nodes.entries()) {
      const next = doc.get(id)!
      expect(next.params?.aspectRatio).toBe(aspect)
      expect(continuesFromOf(next)).toMatchObject({
        elementId: sources[i],
        assetId: `video-${i}`,
        frameAssetId: `frame-video-${i}`,
      })
      const edge = [...doc.edges()].find((e) => e.to[0] === id)!
      expect(doc.get(edge.from[0])?.assetId).toBe(`frame-video-${i}`)
    }
    const edges = [...doc.edges()]
    doc.undo.undo()
    expect([...doc.elements()]).toHaveLength(4)
    expect([...doc.edges()]).toHaveLength(1)
    doc.undo.redo()
    expect([...doc.elements()]).toEqual(elements)
    expect([...doc.edges()]).toEqual(edges)
    doc.destroy()
  },
)
