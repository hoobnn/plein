// @vitest-environment happy-dom
import type { Engine } from '@plein/canvas-core'
import {
  addResults,
  adoptResultManually,
  connect,
  createElement,
  inputEdges,
  removeEdges,
  removeResults,
  type PleinDoc,
} from '@plein/doc'
import { node, openDoc } from '@plein/doc/testing'
import { corePlugin } from '@plein/nodes'
import { describeNode, referenceBindings, resolveReferenceBindings } from '@plein/plugin-sdk'
import { type Catalog, PREPARED_INPUT_VERSION, type PreparedInput } from '@plein/protocol'
import { createRef } from 'react'
import { afterEach, expect, it } from 'vite-plus/test'
import { useCatalog } from '../../stores/catalog'
import { mockResizeObserver } from '../../testing/browser'
import { renderApp, resetStoreAfterEach } from '../../testing/render'
import { PromptBox } from './PromptBox'
import { migrateReferenceNames } from './referenceNames'

resetStoreAfterEach(useCatalog)
const docs: PleinDoc[] = []
afterEach(() => docs.splice(0).forEach((doc) => doc.destroy()))

function fixture() {
  mockResizeObserver()
  const doc = openDoc()
  docs.push(doc)
  const nodes = ['plein/video', 'plein/image'].map((type) =>
    describeNode(
      corePlugin.nodes.find((n) => n.type === type)!,
      'plein/core',
    ),
  )
  useCatalog.setState({ catalog: { nodes } as unknown as Catalog })
  function add(type: string, name: string, params: Record<string, unknown> = {}) {
    const spec = nodes.find((n) => n.type === type)!
    return createElement(
      doc,
      node({ name, nodeType: type, params, ports: { inputs: spec.inputs, outputs: spec.outputs } }),
    )
  }
  function editor(id: string, status: PreparedInput['status'] = 'ready') {
    const prepared: PreparedInput = {
      v: PREPARED_INPUT_VERSION,
      nodeType: 'plein/video',
      nodeId: id,
      preparedAt: 1,
      status,
      params: {},
      inputs: {},
      refs: [],
      notices: [],
      blocked: [],
    }
    return (
      <PromptBox
        ref={createRef()}
        engine={{ doc } as Engine}
        selfId={id}
        prepared={prepared}
        value={String(doc.get(id)!.params!.prompt)}
        presets={[]}
        placeholder=""
        onChange={() => {}}
        onPreset={() => {}}
      />
    )
  }
  return { doc, add, editor }
}

it.each([true, false])(
  '打开旧工程时同源主视频和尾帧保留各自的引用编号，视频在前 %s',
  (videoFirst) => {
    const { doc, add, editor } = fixture()
    const source = add('plein/video', '前镜')
    const video = { type: 'video' as const, assetId: 'vid', source }
    const image = { type: 'image' as const, assetId: 'frame', source }
    addResults(doc, source, [
      { id: 'v', port: 'video', value: video, outputGroup: '0', runId: 'r', at: 1 },
      { id: 't', port: 'lastFrame', value: image, outputGroup: '0', runId: 'r', at: 1 },
    ])
    const prompt = videoFirst ? '@video1 结束于@image1' : '把@image1 接在@video1 后面'
    const target = add('plein/video', '视频', {
      mode: 'reference',
      prompt,
      referenceBindings: { image1: image, video1: video },
    })
    const items = [
      { ...video, sourcePort: 'video' },
      { ...image, sourcePort: 'lastFrame' },
    ]
    if (!videoFirst) items.reverse()
    for (const item of items)
      expect(connect(doc, [source, item.sourcePort], [target, item.type + 's'])).toBeTruthy()
    renderApp(editor(target))
    const params = doc.get(target)!.params!
    expect(referenceBindings(params)).toMatchObject({
      前镜: { ...video, sourcePort: 'video' },
      前镜·尾帧: { ...image, sourcePort: 'lastFrame' },
    })
    expect(resolveReferenceBindings(String(params.prompt), items, params)).toEqual({ prompt })
  },
)

it.each(['undo', 'adopt', 'detach'])(
  '删除采用项后首次打开保留编号，之后可恢复或明确断开 %s',
  (action) => {
    const { doc, add, editor } = fixture()
    const source = add('plein/image', '角色')
    const image = { type: 'image' as const, assetId: 'a', source }
    addResults(
      doc,
      source,
      ['a', 'b'].map((id) => ({
        id,
        port: 'images',
        value: { type: 'image' as const, assetId: id },
        runId: 'r',
        at: 1,
      })),
    )
    const prompt = '@image1 转身'
    const target = add('plein/video', '视频', {
      mode: 'reference',
      prompt,
      referenceBindings: { image1: image },
    })
    expect(connect(doc, [source, 'images'], [target, 'images'])).toBeTruthy()
    doc.undo.clear()
    expect(removeResults(doc, [{ elementId: source, resultId: 'a' }])).toBe(1)
    const view = renderApp(editor(target, 'unprepared'))
    expect(doc.get(target)!.params?.prompt).toBe(prompt)
    // 即使服务端返回空的成功预览，来源尚在，不能当成被删。
    view.rerender(editor(target))
    expect(doc.get(target)!.params?.prompt).toBe(prompt)
    if (action === 'detach') {
      removeEdges(
        doc,
        inputEdges(doc, target).map((edge) => edge.id),
      )
      view.rerender(editor(target))
      expect(referenceBindings(doc.get(target)!.params).image1).toBeUndefined()
      return
    }
    if (action === 'undo') doc.undo.undo()
    else expect(adoptResultManually(doc, source, 'b')).toBe(true)
    view.rerender(editor(target))
    const params = doc.get(target)!.params!
    expect(params.prompt).toBe('@角色 转身')
    const current = { ...image, assetId: action === 'undo' ? 'a' : 'b', sourcePort: 'images' }
    expect(resolveReferenceBindings(String(params.prompt), [current], params)).toEqual({ prompt })
  },
)

it('旧绑定无法区分同源的多个输出时整批保留原文和绑定', () => {
  const { doc, add } = fixture()
  const source = add('plein/video', '前镜')
  const image = { type: 'image' as const, assetId: 'frame', source }
  const video = { type: 'video' as const, assetId: 'vid', source }
  const target = add('plein/video', '视频', {
    mode: 'reference',
    prompt: '@image1 @video1',
    referenceBindings: { image1: image, video1: video },
  })
  const original = doc.get(target)!.params
  migrateReferenceNames(doc, target, [image, video])
  expect(doc.get(target)!.params).toEqual(original)
  migrateReferenceNames(doc, target, [
    { ...video, sourcePort: 'video' },
    { ...image, sourcePort: 'firstFrame' },
    { ...image, sourcePort: 'lastFrame' },
  ])
  expect(doc.get(target)!.params).toEqual(original)
})
