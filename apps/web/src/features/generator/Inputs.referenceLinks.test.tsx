// @vitest-environment happy-dom
import { addResults, connect, createElement, inputEdges, type PleinDoc, setParam } from '@plein/doc'
import { box, node, openDoc } from '@plein/doc/testing'
import { videoNode } from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import type { PreparedInput } from '@plein/protocol'
import { afterEach, expect, it } from 'vite-plus/test'
import { useDocVersion } from '../../canvas/hooks'
import { upstreams, type NodeInfo } from '../../canvas/nodes'
import { mediaTestEngine } from '../../shell/media-tools/testEngine'
import { useCanvas } from '../../stores/canvas'
import { act, renderApp, screen, within } from '../../testing/render'
import { Inputs } from './Inputs'
import { bindReferenceName } from './referenceNames'

const docs: PleinDoc[] = []
afterEach(() => docs.splice(0).forEach((doc) => doc.destroy()))

function fixture(mode = 'reference') {
  const doc = openDoc()
  docs.push(doc)
  const info = { ...describeNode(videoNode, 'plein/core'), executable: true } as NodeInfo
  const target = createElement(
    doc,
    node({
      nodeType: info.type,
      params: { mode, prompt: '参考' },
      ports: { inputs: info.inputs, outputs: info.outputs },
    }),
  )
  const engine = mediaTestEngine(doc)
  const show = (preview: () => Partial<PreparedInput>) => {
    function Harness() {
      useDocVersion(doc)
      const prepared: PreparedInput = {
        v: 1,
        nodeId: target,
        nodeType: info.type,
        preparedAt: 1,
        status: 'ready',
        inputs: {},
        params: {},
        refs: [],
        sent: [],
        unsent: [],
        notices: [],
        blocked: [],
        ...preview(),
      }
      return (
        <Inputs
          engine={engine}
          node={info}
          el={doc.get(target)!}
          ups={upstreams(engine, target, null)}
          prepared={prepared}
        />
      )
    }
    doc.flush()
    return renderApp(<Harness />).user
  }
  const order = (port: string) => inputEdges(doc, target, port).map((edge) => edge.from[0])
  return { doc, target, engine, show, order }
}

it.each(['video', 'audio'] as const)(
  '同一 %s 素材的两个副本按真实来源定位、移动、替换与断开',
  async (kind) => {
    const { doc, target, engine, show, order } = fixture()
    const port = `${kind}s`
    const first = createElement(doc, box({ kind, assetId: 'same', name: '甲' }))
    const second = createElement(doc, box({ kind, assetId: 'same', name: '乙' }))
    const replacement = createElement(doc, box({ kind, assetId: 'different', name: '丙' }))
    connect(doc, [first, kind], [target, port])
    connect(doc, [second, kind], [target, port])
    const user = show(() => ({
      inputs: {
        [port]: order(port).map((source) => ({
          type: kind,
          assetId: doc.get(source)!.assetId,
          source,
          sourcePort: kind,
        })),
      },
    }))
    const manage = async (index: number, action: string) => {
      await user.click(screen.getByRole('button', { name: `管理参考 ${index}` }))
      await user.click(screen.getByRole('button', { name: action }))
      act(() => doc.flush())
    }
    await manage(2, '定位参考 2')
    expect(engine.selection.set).toHaveBeenLastCalledWith([second])
    expect(engine.zoomToFit).toHaveBeenLastCalledWith([second])
    await manage(2, '向前移动参考 2')
    expect(order(port)).toEqual([second, first])
    await manage(1, '向后移动参考 1')
    expect(order(port)).toEqual([first, second])
    await manage(2, '替换参考 2')
    await user.click(screen.getByRole('combobox', { name: '替换参考素材' }))
    await user.click(screen.getByRole('option', { name: /丙/ }))
    act(() => doc.flush())
    expect(order(port)).toEqual([first, replacement])
    act(() => {
      doc.undo.undo()
      doc.flush()
    })
    await manage(2, '断开「乙」')
    expect(order(port)).toEqual([first])
  },
)

it('同来源的两个视频口按 sourcePort 管理，旧输入没有端口且歧义时不能断开', async () => {
  const { doc, target, show } = fixture()
  const source = createElement(
    doc,
    node({
      name: '多路视频',
      ports: {
        inputs: [],
        outputs: [
          { id: 'a', type: 'video', label: '镜头一' },
          { id: 'b', type: 'video', label: '镜头二' },
        ],
      },
    }),
  )
  addResults(
    doc,
    source,
    ['a', 'b'].map((port) => ({
      id: port,
      port,
      runId: 'r',
      at: 1,
      value: { type: 'video', assetId: 'same' },
    })),
  )
  for (const port of ['a', 'b']) connect(doc, [source, port], [target, 'videos'])
  const user = show(() => ({
    inputs: {
      videos: [
        { type: 'video', assetId: 'same', source },
        { type: 'video', assetId: 'same', source, sourcePort: 'b' },
      ],
    },
  }))
  await user.click(screen.getByRole('button', { name: '管理参考 1' }))
  expect(screen.queryByRole('button', { name: /断开/ })).toBeNull()
  await user.click(screen.getByRole('button', { name: '管理参考 2' }))
  await user.click(screen.getByRole('button', { name: '断开「多路视频」' }))
  expect(inputEdges(doc, target, 'videos').map((e) => e.from)).toEqual([[source, 'a']])
})

it('旧记录没有 sent 和来源字段时按连线顺序分配编号，每条边只用一次', async () => {
  const { doc, target, show, order } = fixture()
  const first = createElement(doc, box({ kind: 'audio', assetId: 'same', name: '原声' }))
  const copy = createElement(doc, box({ kind: 'audio', assetId: 'same', name: '副本' }))
  for (const source of [first, copy]) connect(doc, [source, 'audio'], [target, 'audios'])
  const user = show(() => ({
    sent: undefined,
    inputs: { audios: order('audios').map(() => ({ type: 'audio', assetId: 'same' })) },
  }))
  const tiles = within(screen.getByLabelText('实际送入的参考素材')).getAllByRole('group')
  const tokens = tiles.map((tile) => tile.querySelector('[data-token]')?.getAttribute('data-token'))
  expect(tokens.every(Boolean)).toBe(true)
  expect(new Set(tokens).size).toBe(2)
  await user.click(screen.getByRole('button', { name: '管理参考 2' }))
  await user.click(screen.getByRole('button', { name: '断开「副本」' }))
  expect(order('audios')).toEqual([first])
})

it('准备失败时，已有的尾帧缺图提示与补列的视频口各管理自己的连线', async () => {
  const { doc, target, show, order } = fixture()
  const source = createElement(
    doc,
    node({
      name: '前镜',
      nodeType: 'plein/video',
      ports: { inputs: [], outputs: videoNode.outputs },
    }),
  )
  connect(doc, [source, 'lastFrame'], [target, 'images'])
  connect(doc, [source, 'video'], [target, 'videos'])
  const user = show(() => ({
    status: 'unprepared',
    unsent: [
      {
        name: '前镜',
        elementId: source,
        reason: 'no_image',
        message: '尾帧不可用',
        origins: ['edge'],
      },
    ],
  }))
  await user.click(screen.getByText('未送入 · 2'))
  const row = screen.getByText('尾帧不可用').closest('li')!
  await user.click(within(row).getByRole('button', { name: '断开未送入参考「前镜」' }))
  expect(order('images')).toEqual([])
  expect(order('videos')).toEqual([source])
})

it.each([false, true])(
  '输入准备失败时保留视频和有效音频的管理，不占送入编号（待采用 %s）',
  async (pending) => {
    const { doc, target, show, order } = fixture()
    const video = createElement(
      doc,
      node({
        name: '上游视频',
        nodeType: 'plein/video',
        ports: { inputs: [], outputs: videoNode.outputs },
      }),
    )
    if (pending)
      addResults(
        doc,
        video,
        [
          {
            id: 'r',
            port: 'video',
            runId: 'run',
            at: 1,
            value: { type: 'video', assetId: 'v' },
          },
        ],
        { adopt: false },
      )
    const audio = createElement(doc, box({ kind: 'audio', assetId: 'a', name: '正常音频' }))
    connect(doc, [video, 'video'], [target, 'videos'])
    connect(doc, [audio, 'audio'], [target, 'audios'])
    const user = show(() => ({
      status: 'unprepared',
      blocked: [{ code: 'prepare_failed', message: '输入准备失败' }],
    }))
    expect(screen.getByText(/送入 0 项/)).toBeTruthy()
    expect(
      within(screen.getByLabelText('实际送入的参考素材')).queryAllByRole('group'),
    ).toHaveLength(0)
    await user.click(screen.getByText('未送入 · 2'))
    expect(screen.getByText(pending ? /有候选待采用/ : /上游还没有结果/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: '预览未送入参考「上游视频」' })).toBeNull()
    await user.click(screen.getByRole('button', { name: '预览未送入参考「正常音频」' }))
    expect(useCanvas.getState().viewer).toMatchObject({ kind: 'audio', assetId: 'a' })
    await user.click(screen.getByRole('button', { name: '断开未送入参考「上游视频」' }))
    expect(order('videos')).toEqual([])
    expect(order('audios')).toEqual([audio])
  },
)

it.each([true, false])(
  '同素材绑定和找不到原来源的旧边都不能断开初稿的有效连线（另有送入项 %s）',
  async (sent) => {
    const { doc, target, show, order } = fixture()
    const first = createElement(doc, box({ name: '初稿', assetId: 'same' }))
    const copy = createElement(doc, box({ name: '副本', assetId: 'same' }))
    connect(doc, [first, 'image'], [target, 'images'])
    const name = bindReferenceName(doc, target, {
      type: 'image',
      source: copy,
      sourcePort: 'image',
      assetId: 'same',
    })
    setParam(doc, target, 'prompt', `@${name}`)
    const user = show(() => ({
      sent: sent
        ? [
            {
              index: 1,
              token: '图片1',
              name: '初稿',
              elementId: first,
              assetId: 'same',
              origins: ['edge'],
            },
          ]
        : [],
      unsent: [
        {
          name,
          elementId: copy,
          assetId: 'same',
          reason: 'not_sent',
          message: '副本未送入',
          origins: ['binding'],
        },
        {
          name: '旧连线',
          elementId: 'removed',
          assetId: 'same',
          reason: 'not_sent',
          message: '连线已失效',
          origins: ['edge'],
        },
      ],
    }))
    await user.click(screen.getByText('未送入 · 2'))
    expect(screen.queryByRole('button', { name: /断开未送入|替换未送入|移动未送入/ })).toBeNull()
    if (sent) {
      await user.click(screen.getByRole('button', { name: '管理参考 1' }))
      expect(screen.getByRole('button', { name: '断开「初稿」' })).toBeTruthy()
    }
    expect(order('images')).toEqual([first])
  },
)

it('文生视频只有图片连线时，即使保留旧必需参数也不再承诺必需', async () => {
  const { doc, target, show } = fixture('text')
  const image = createElement(doc, box({ name: '原图', assetId: 'asset' }))
  connect(doc, [image, 'image'], [target, 'images'])
  setParam(doc, target, 'requiredRefs', [image])
  const user = show(() => ({
    unsent: [
      {
        name: '原图',
        elementId: image,
        assetId: 'asset',
        reason: 'unsupported',
        message: '文生视频模式不使用参考图',
        origins: ['edge'],
      },
    ],
  }))
  await user.click(screen.getByText('未送入 · 1'))
  expect(screen.getByRole('button', { name: '断开未送入参考「原图」' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /必需|可选/ })).toBeNull()
})

it.each([false, true])(
  '文生视频的旧连线无来源 ID 时仅能管理唯一命中项，也不能设为必需（多副本 %s）',
  async (duplicate) => {
    const { doc, target, show, order } = fixture('text')
    for (const name of duplicate ? ['原图', '副本'] : ['原图']) {
      const source = createElement(doc, box({ name, assetId: 'same' }))
      connect(doc, [source, 'image'], [target, 'images'])
    }
    const user = show(() => ({
      unsent: [
        {
          name: '旧参考',
          assetId: 'same',
          reason: 'unsupported',
          message: '文生视频不使用参考图',
          origins: ['edge'],
        },
      ],
    }))
    await user.click(screen.getByText('未送入 · 1'))
    expect(screen.queryByRole('button', { name: /必需|可选/ })).toBeNull()
    const remove = screen.queryByRole('button', { name: '断开未送入参考「旧参考」' })
    if (duplicate) expect(remove).toBeNull()
    else {
      await user.click(remove!)
      expect(order('images')).toEqual([])
    }
  },
)
