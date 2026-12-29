import {
  connect,
  inputEdges,
  reorderInputs,
  replaceInput,
  sequenceInstancesOf,
  setParams,
  updateElement,
} from '@plein/doc'
import { sequenceNode } from '@plein/nodes'
import { expect, it, vi } from 'vite-plus/test'
import { bootServer, createCanvas } from '../testing'
import { Rooms, sqliteDocStore } from '../sync/rooms'
import { linkStore } from './store'
import { runCli } from './cli'
import { jimengCanvas } from './jimeng-canvas'
import type { DraftNode } from './jimeng-canvas-client'
import { externalService } from './service'

vi.mock('./cli', () => ({ runCli: vi.fn() }))
const ref = { provider: 'jimeng-canvas' as const, target: '32d9874c-afe2-4314-9a5d-39e0457556d4' }
const source = (id: string, type = 'video') => ({ kind: 'node', id: 'node_' + id, title: id, type })
const track = (...ids: string[]) => ({
  tracks: [{ kind: 'visual', clips: ids.map((id) => ({ source: source(id) })) }],
})
const main = (id: string) => ({ main: source(id, 'image') })

async function fixture() {
  const { server } = await bootServer()
  const { id, doc } = await createCanvas(server)
  const nodes: Record<string, DraftNode> = {}
  for (const name of ['V', 'X', 'A', 'B', 'C', 'D', 'M', 'T', 'S']) {
    nodes[name] = {
      nodeId: 'node_' + name,
      title: name,
      type: ['V', 'X'].includes(name) ? 'video' : 'image',
    }
  }
  const memo = nodes.M!
  memo.type = 'text'
  const timeline = nodes.T!
  timeline.type = 'timeline'
  timeline.timelineTracks = track('V')
  const subject = nodes.S!
  subject.type = 'element'
  subject.description = '灰色外套'
  subject.subjectBindings = main('A')
  vi.mocked(runCli).mockImplementation(async (_, args) => {
    if (args.includes('--help')) return '  ls  list\n  --x float\n  --y float'
    const items = Object.values(nodes)
    const base = { projectId: ref.target, draftVersion: 1 }
    if (args[1] === 'ls')
      return JSON.stringify({
        ok: true,
        data: { ...base, items, offset: 0, total: items.length, hasMore: false },
      })
    if (args[1] !== 'show') throw new Error('Unexpected CLI command')
    return JSON.stringify({
      ok: true,
      data: {
        ...base,
        nodes: items
          .filter((node) => args.includes(node.nodeId))
          .map((node) => ({ node, result: 'FOUND' })),
      },
    })
  })
  const service = externalService(server.db, server.rooms, {
    'jimeng-canvas': jimengCanvas,
    'jimeng-novel': jimengCanvas,
    'kling-canvas': jimengCanvas,
  })
  const preview = async () => (await service.run(id, ref)).rows
  const row = async (name: string) => (await preview()).find((r) => r.remoteId === 'node_' + name)!
  const ids = new Map<string, string>()
  const local = (name: string) => ids.get(name)!
  async function add(...names: string[]) {
    const rows = (await preview())
      .filter((r) => names.some((name) => r.remoteId === 'node_' + name))
      .map(({ rowId, revision }) => ({ rowId, revision }))
    expect(rows).toHaveLength(names.length)
    const result = await service.run(id, ref, { ...ref, rows })
    for (const { localId, remoteId } of result.applied!) ids.set(remoteId!.slice(5), localId!)
  }
  async function pull(name: string, action: 'pull' | 'merge-pull' = 'pull') {
    const { rowId, revision } = await row(name)
    await service.run(id, ref, { ...ref, action, rowId, revision })
  }
  const element = (name: string) => doc.get(local(name))!
  const inputs = (name: string, port: string) => inputEdges(doc, local(name), port)
  const clips = () => sequenceInstancesOf(element('T'))
  const store = linkStore(server.db, id)
  function persisted(name: string) {
    const rooms = new Rooms(sqliteDocStore(server.db))
    try {
      return rooms.withDoc(id, (view) => ({
        element: view.get(local(name)),
        edges: inputEdges(view, local(name)),
      }))
    } finally {
      rooms.closeAll()
    }
  }
  return {
    nodes,
    timeline,
    subject,
    doc,
    row,
    add,
    pull,
    element,
    inputs,
    local,
    clips,
    store,
    persisted,
  }
}

it('修改时间轴标题和位置不改 v2 实例、已有剪辑参数或连线', async () => {
  const { doc, timeline, add, pull, local, element, inputs, clips, row, persisted } =
    await fixture()
  timeline.layout = { x: 10, y: 20 }
  await add('V', 'T')
  setParams(doc, local('T'), {
    clips: [{ ...clips()[0]!, in: 1, out: 3, sound: 'native' }],
    aspectRatio: '16:9',
    subtitles: false,
  })
  const before = element('T').params
  const edges = inputs('T', 'clips')
  timeline.title = '第二集'
  timeline.layout = { x: 12, y: 30 }
  await pull('T')
  expect(element('T')).toMatchObject({ name: '第二集', x: 12, y: 30 })
  expect(element('T').params).toEqual(before)
  expect(clips()).toHaveLength(1)
  expect(sequenceNode.params.safeParse(element('T').params).success).toBe(true)
  expect(inputs('T', 'clips')).toEqual(edges)
  expect(persisted('T')).toMatchObject({ element: { params: before }, edges })
  expect((await row('T')).state).toBe('synced')
})

it('未确认的换片不能借助导入便签或新来源改写时间轴，合并时采用线上轨道和本地标题', async () => {
  const { doc, timeline, add, pull, local, element, inputs, clips, row, persisted } =
    await fixture()
  await add('V', 'T')
  const before = element('T').params
  const edges = inputs('T', 'clips')
  timeline.timelineTracks = track('X')
  expect((await row('T')).state).toBe('remote-changed')
  await add('X')
  updateElement(doc, local('T'), { name: '本地标题' })
  await add('M')
  expect(element('T').params).toEqual(before)
  expect(inputs('T', 'clips')).toEqual(edges)
  expect(persisted('T')).toMatchObject({ element: { params: before }, edges })
  expect((await row('T')).state).toBe('conflict')
  await pull('T', 'merge-pull')
  expect(element('T').name).toBe('本地标题')
  expect(element('T').params).toMatchObject({
    externalTracks: [{ kind: 'visual', sources: ['node_X'] }],
    externalSummary: expect.stringContaining('node_X'),
  })
  expect(clips().map((c) => c.source)).toEqual([local('X')])
  expect(inputs('T', 'clips').map((e) => e.from[0])).toEqual([local('X')])
  expect(sequenceNode.params.safeParse(element('T').params).success).toBe(true)
  expect((await row('T')).changes).toEqual({ title: 'local' })
})

it.each([true, false])(
  '重复来源按出现次数建立实例并复用边，保留未变剪辑设置，分批 %s',
  async (partial) => {
    const { doc, timeline, add, pull, local, element, inputs, clips } = await fixture()
    timeline.timelineTracks = track('V', 'X', 'V')
    if (partial) {
      await add('T', 'X')
      await add('V')
    } else await add('V', 'X', 'T')
    const initial = clips()
    expect(initial.map((c) => c.source)).toEqual(['V', 'X', 'V'].map(local))
    expect(new Set(initial.map((c) => c.clipInstanceId)).size).toBe(3)
    expect(inputs('T', 'clips').map((e) => e.from[0])).toEqual(['V', 'X'].map(local))
    expect(initial[0]!.edgeId).toBe(initial[2]!.edgeId)
    const trim = { ...initial[1]!, in: 1, speed: 2, sound: 'native' }
    setParams(doc, local('T'), { clips: [initial[0], trim, initial[2]] })
    timeline.timelineTracks = track('X', 'V')
    await pull('T')
    expect(clips()).toEqual([trim, initial[0]])
    expect(sequenceNode.params.safeParse(element('T').params).success).toBe(true)
  },
)

it('主体以完整摘要核对，合并素材后保留本地标题，描述独立可编辑', async () => {
  const { doc, subject, add, pull, local, element, inputs, row } = await fixture()
  await add('A', 'B', 'S')
  expect((await row('S')).state).toBe('synced')
  subject.subjectBindings = main('B')
  expect((await row('S')).state).toBe('remote-changed')
  updateElement(doc, local('S'), { name: '本地人物' })
  await pull('S', 'merge-pull')
  expect(element('S')).toMatchObject({
    name: '本地人物',
    params: { description: '灰色外套', externalSummary: expect.stringContaining('node_B') },
  })
  expect(inputs('S', 'references').map((e) => e.from[0])).toEqual([local('B')])
  expect((await row('S')).changes).toEqual({ title: 'local' })
  subject.title = '本地人物'
  expect((await row('S')).state).toBe('synced')
  setParams(doc, local('S'), { description: '' })
  expect((await row('S')).state).toBe('local-changed')
  subject.title = '改名'
  await pull('S', 'merge-pull')
  expect(element('S').params?.description).toBe('')
  expect((await row('S')).changes).toEqual({ text: 'local' })
  subject.description = '红色外套'
  expect((await row('S')).state).toBe('conflict')
  await pull('S')
  expect(element('S').params?.description).toBe('红色外套')
  expect((await row('S')).state).toBe('synced')
})

it('仅明确的空引用可以清空最后一条托管边，手动新增和替换的边均保留', async () => {
  const { doc, subject, timeline, add, pull, local, element, inputs, row } = await fixture()
  await add('A', 'B', 'C', 'S', 'T', 'V')
  const before = inputs('S', 'references')
  subject.subjectBindings = undefined
  await expect(pull('S')).rejects.toThrow('部分引用')
  expect(inputs('S', 'references')).toEqual(before)
  const sourcePort = before[0]!.from[1]
  const manual = connect(doc, [local('B'), sourcePort], [local('S'), 'references'])!
  subject.subjectBindings = { main: { kind: 'node' } }
  await expect(pull('S')).rejects.toThrow('部分引用')
  subject.subjectBindings = {}
  await pull('S')
  expect(inputs('S', 'references')).toEqual([manual])
  expect((await row('S')).state).toBe('synced')
  subject.subjectBindings = main('A')
  await pull('S')
  const restored = inputs('S', 'references').find((e) => e.from[0] === local('A'))!
  expect(replaceInput(doc, restored.id, [local('C'), sourcePort])).toBe(true)
  subject.subjectBindings = {}
  await pull('S')
  expect(inputs('S', 'references').map((e) => e.from[0])).toEqual(['B', 'C'].map(local))
  const timelineBefore = element('T').params
  timeline.timelineTracks = { tracks: [], clipsTruncated: true }
  await expect(pull('T')).rejects.toThrow('部分引用')
  expect(element('T').params).toEqual(timelineBefore)
  expect(inputs('T', 'clips')).toHaveLength(1)
  timeline.timelineTracks = { tracks: [] }
  await pull('T')
  expect(inputs('T', 'clips')).toEqual([])
  expect(element('T').params?.clips).toEqual([])
})

it.each([true, false])(
  '分批补齐视频图像参考时保持整批顺序，并尊重手工排序，分批 %s',
  async (partial) => {
    const { nodes, doc, add, local, element, inputs } = await fixture()
    nodes.V!.generation = { references: ['A', 'B', 'C', 'D'].map((id) => source(id, 'image')) }
    if (partial) {
      await add('V', 'B')
      await add('A')
    } else await add('V', 'A', 'B')
    expect(element('V').params?.mode).toBe('reference')
    const existing = inputs('V', 'images')
    expect(existing.map((e) => e.from[0])).toEqual(['A', 'B'].map(local))
    reorderInputs(doc, [local('V'), 'images'], existing.map((e) => e.id).reverse())
    await add('D')
    await add('C')
    expect(inputs('V', 'images').map((e) => e.from[0])).toEqual(['B', 'A', 'D', 'C'].map(local))
  },
)

it('旧版绑定仅从已接受摘要恢复托管来源，保持独立本地连线', async () => {
  const { store, doc, add, inputs, local, row, pull, subject, timeline, clips } = await fixture()
  subject.description = '第一行\n第二行'
  await add('A', 'B', 'S', 'V', 'X', 'T')
  const existing = inputs('S', 'references')[0]!
  const manual = connect(doc, [local('B'), existing.from[1]], [local('S'), 'references'])!
  for (const link of store.list(ref)) {
    const { title, text } = link.baseline
    store.updateBaseline(ref, link.localId, { title, text })
  }
  expect((await row('S')).state).toBe('synced')
  subject.subjectBindings = {}
  await pull('S')
  expect(inputs('S', 'references')).toEqual([manual])
  timeline.timelineTracks = track('X')
  await pull('T')
  expect(clips().map((clip) => clip.source)).toEqual([local('X')])
  expect(inputs('T', 'clips').map((edge) => edge.from[0])).toEqual([local('X')])
})

it('本地复制的剪辑继续使用原有来源，远端移除其托管片段不会连带清空', async () => {
  const { doc, add, inputs, local, pull, timeline, clips } = await fixture()
  await add('V', 'T')
  const copy = { ...clips()[0]!, clipInstanceId: 'manual-clip', speed: 2 }
  setParams(doc, local('T'), { clips: [...clips(), copy] })
  timeline.timelineTracks = track()
  await pull('T')
  expect(clips()).toEqual([copy])
  expect(inputs('T', 'clips').map((e) => e.id)).toEqual([copy.edgeId])
})

it('补上已确认来源不能提前接收新的远端描述', async () => {
  const { add, row, subject, inputs, element } = await fixture()
  await add('S')
  subject.description = '另一件外套'
  await add('A')
  expect(inputs('S', 'references')).toHaveLength(1)
  expect(element('S').params?.description).toBe('灰色外套')
  expect((await row('S')).state).toBe('remote-changed')
})

it('没有远端素材的主体可以单独更新描述', async () => {
  const { add, row, subject, pull, element } = await fixture()
  subject.subjectBindings = undefined
  await add('S')
  subject.description = '另一件外套'
  await pull('S')
  expect(element('S').params?.description).toBe(subject.description)
  expect((await row('S')).state).toBe('synced')
})

it('轨道参数无效时不提前改名，也不推进同步基线', async () => {
  const { add, pull, row, element, timeline, clips } = await fixture()
  await add('T', 'V')
  const before = clips()
  timeline.title = '尚未确认的标题'
  timeline.timelineTracks = { tracks: [{ kind: '', clips: track('X').tracks[0]!.clips }] }
  await expect(pull('T')).rejects.toThrow()
  expect(element('T').name).toBe('T')
  expect(clips()).toEqual(before)
  timeline.title = 'T'
  timeline.timelineTracks = track('V')
  expect((await row('T')).state).toBe('synced')
})

it('相同的截断摘要只改名时，不尝试重建不完整轨道', async () => {
  const { timeline, add, pull, element, inputs } = await fixture()
  timeline.timelineTracks = { ...track('V'), clipsTruncated: true }
  await add('V', 'T')
  const before = element('T').params
  const edges = inputs('T', 'clips')
  timeline.title = '新标题'
  await pull('T')
  expect(element('T').name).toBe('新标题')
  expect(element('T').params).toEqual(before)
  expect(inputs('T', 'clips')).toEqual(edges)
})

it('双方连续改成相同主体描述时保持一致，后续单侧换图仍能拉取', async () => {
  const { add, doc, local, row, subject, pull, inputs, element } = await fixture()
  await add('A', 'B', 'S')
  for (const description of ['红色外套', '', '新描述\n第二行']) {
    setParams(doc, local('S'), { description })
    expect((await row('S')).state).toBe('local-changed')
    subject.description = description
    for (let i = 0; i < 2; i++) expect((await row('S')).state).toBe('synced')
  }
  subject.subjectBindings = main('B')
  expect((await row('S')).state).toBe('remote-changed')
  await pull('S')
  expect(element('S').params?.description).toBe('新描述\n第二行')
  expect(inputs('S', 'references').map((e) => e.from[0])).toEqual([local('B')])
  expect((await row('S')).state).toBe('synced')
})

it('恢复重复来源时复用手工边，仅清理被同步的片段', async () => {
  const { timeline, doc, add, clips, local, pull, inputs, row, element } = await fixture()
  await add('V', 'X', 'T')
  const [original] = clips()
  const copy = { ...original!, clipInstanceId: 'manual-cut', in: 1, speed: 2 }
  setParams(doc, local('T'), { clips: [original, copy] })
  timeline.timelineTracks = track()
  await pull('T')
  expect(clips()).toEqual([copy])
  timeline.timelineTracks = track('V', 'V')
  await pull('T')
  const after = clips()
  expect(after).toHaveLength(3)
  expect(after[0]).toEqual(copy)
  expect(new Set(after.map((c) => c.clipInstanceId)).size).toBe(3)
  expect(new Set(after.map((c) => c.edgeId))).toEqual(new Set([copy.edgeId]))
  timeline.timelineTracks = track('V', 'X', 'V')
  await pull('T')
  expect(clips().map((c) => c.source)).toEqual(['V', 'V', 'X', 'V'].map(local))
  expect(clips()[1]!.clipInstanceId).toBe(after[1]!.clipInstanceId)
  expect(clips()[3]!.clipInstanceId).toBe(after[2]!.clipInstanceId)
  timeline.timelineTracks = track()
  await pull('T')
  expect(clips()).toEqual([copy])
  expect(inputs('T', 'clips').map((e) => e.id)).toEqual([copy.edgeId])
  expect(sequenceNode.params.safeParse(element('T').params).success).toBe(true)
  expect((await row('T')).state).toBe('synced')
})
