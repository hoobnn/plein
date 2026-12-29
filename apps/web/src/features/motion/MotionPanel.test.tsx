// @vitest-environment happy-dom
import type { Engine } from '@plein/canvas-core'
import { addResults, createDoc, createElement, removeResults, setParam, writeRun } from '@plein/doc'
import { MotionParams } from '@plein/nodes'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { api } from '../../api/client'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { mockFetch } from '../../testing/fetch'
import {
  act,
  fireEvent,
  renderApp,
  resetStoreAfterEach,
  screen,
  waitFor,
} from '../../testing/render'
import { StageEditor } from '../stage/StageEditor'
import { watchMotionHistory } from './history'
import { MotionEditor } from './MotionEditor'
import * as sdk from './sdk'

// 此文件验证编辑与写入；隔离播放器协议由 MotionPreview.test.tsx 独立验证。
vi.mock('./MotionPreview', () => ({ MotionPreview: () => <div aria-label="预览边界" /> }))
resetStoreAfterEach(useCatalog)
beforeEach(() => {
  vi.spyOn(api, 'mediaCaps').mockResolvedValue({
    ffmpeg: true,
    subtitles: true,
    rubberband: false,
    motionRenderer: { ready: true },
  })
})
const cleanup: Array<() => void> = []
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()))
function fixture(nodeId?: string, canvasId = 'canvas') {
  const doc = createDoc(undefined, { schedule: () => {} })
  const off = watchMotionHistory(doc)
  cleanup.push(() => {
    off()
    doc.destroy()
  })
  const id = createElement(doc, {
    id: nodeId,
    kind: 'node',
    nodeType: 'plein/motion',
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    params: MotionParams.parse({}),
  })
  const engine = {
    doc,
    onStateChange: () => () => {},
    selection: { onChange: () => () => {}, set: vi.fn() },
    zoomToFit: vi.fn(),
  } as unknown as Engine
  useCanvas.setState({ engine, canvasId })
  const readonly = (value: boolean) =>
    act(() => {
      doc.readOnly = value
      doc.mutable(id)!.set('name', value ? '只读' : '可写')
      doc.flush()
    })
  return { doc, id, readonly }
}
function setup(output?: string) {
  const f = fixture()
  if (output) setParam(f.doc, f.id, 'output', output)
  useCanvas.getState().openMotion(f.id)
  return { ...f, ...renderApp(<MotionEditor />) }
}

it('服务器缺少浏览器时禁用候选渲染并提示配置方式，保留编辑和预览，重开后可恢复', async () => {
  vi.mocked(api.mediaCaps).mockResolvedValueOnce({
    ffmpeg: true,
    subtitles: true,
    rubberband: false,
    motionRenderer: {
      ready: false,
      missing: 'chrome',
      message: '请检查 PLEIN_HYPERFRAMES_CHROME_PATH',
    },
  })
  const f = setup()
  const button = () => screen.getByRole<HTMLButtonElement>('button', { name: '渲染为候选' })
  // 第一次打开会异步加载编辑器和 SDK，等面板挂载后再检查渲染服务的响应。
  await screen.findByRole('dialog', { name: '动态合成' }, { timeout: 4_000 })
  await screen.findByText(/PLEIN_HYPERFRAMES_CHROME_PATH/)
  expect(button().disabled).toBe(true)
  expect(screen.getByLabelText('预览边界')).toBeTruthy()
  const title = await screen.findByRole<HTMLInputElement>('textbox', { name: '标题文案' })
  await waitFor(() => expect(title.disabled).toBe(false))
  await f.user.click(screen.getByRole('button', { name: '关闭' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  act(() => useCanvas.getState().openMotion(f.id))
  await waitFor(() => expect(button().disabled).toBe(false))
  expect(screen.queryByText(/PLEIN_HYPERFRAMES_CHROME_PATH/)).toBeNull()
})

it('构图和动态合成关闭时不订阅文档，打开后再关闭会释放所有监听', async () => {
  const { doc, id } = fixture()
  let active = 0
  const subscribe = doc.subscribe.bind(doc)
  vi.spyOn(doc, 'subscribe').mockImplementation((listener) => {
    const off = subscribe(listener)
    active++
    return () => {
      active--
      off()
    }
  })
  const view = renderApp(
    <>
      <StageEditor />
      <MotionEditor />
    </>,
  )
  expect(active).toBe(0)
  act(() => useCanvas.getState().openMotion(id))
  await screen.findByRole('dialog', { name: '动态合成' })
  expect(active).toBeGreaterThan(0)
  await view.user.click(screen.getByRole('button', { name: '关闭' }))
  await waitFor(() => expect(active).toBe(0))
  expect(useCanvas.getState().motion).toBeNull()
  view.unmount()
})

it.each(['同 ID 替换', '删除', '类型变更'] as const)(
  '目标%s时拦住旧面板的草稿提交和关闭事件',
  async (change) => {
    const f = setup()
    const title = await screen.findByRole<HTMLInputElement>('textbox', { name: '标题文案' })
    const close = screen.getByRole('button', { name: '关闭' })
    await waitFor(() => expect(title.disabled).toBe(false))
    const original = title.value
    await f.user.clear(title)
    await f.user.type(title, '旧草稿')
    act(() => {
      f.doc.ydoc.transact(() => {
        if (change === '删除') f.doc.elementMaps.delete(f.id)
        else if (change === '类型变更') f.doc.mutable(f.id)!.set('nodeType', 'plein/text')
        else f.doc.elementMaps.set(f.id, f.doc.mutable(f.id)!.clone())
      }, f.doc.origin)
      f.doc.flush()
      fireEvent.blur(title)
      fireEvent.click(close)
    })
    if (change === '同 ID 替换') {
      const replacement = await screen.findByRole<HTMLInputElement>('textbox', { name: '标题文案' })
      expect(replacement).not.toBe(title)
      expect(replacement.value).toBe(original)
      expect(f.doc.get(f.id)?.params?.overrides).toEqual({})
      expect(useCanvas.getState().motion).toBe(f.id)
    } else {
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(useCanvas.getState().motion).toBeNull()
      expect(useCanvas.getState().notice).toBe('动态合成节点已删除或类型已变更，编辑器已关闭')
      if (change === '类型变更') expect(f.doc.get(f.id)?.params?.overrides).toEqual({})
    }
    f.unmount()
  },
)

it.each(['同 ID 替换', '切换画布', '就地修好', '关闭面板'] as const)(
  '%s后旧损坏面板的恢复按钮不能写入默认值',
  async (change) => {
    const f = setup('invalid-original')
    const restore = await screen.findByRole('button', { name: '恢复默认参数' })
    let expected = 'invalid-original'
    let next: ReturnType<typeof fixture> | undefined
    act(() => {
      if (change === '同 ID 替换') {
        f.doc.elementMaps.set(f.id, f.doc.mutable(f.id)!.clone())
        expected = 'invalid-replacement'
        setParam(f.doc, f.id, 'output', expected)
      } else if (change === '切换画布') {
        next = fixture(f.id, 'other-canvas')
        setParam(next.doc, next.id, 'output', 'invalid-other')
      } else if (change === '就地修好') {
        expected = 'transparent-webm'
        setParam(f.doc, f.id, 'output', expected)
      } else useCanvas.getState().openMotion(null)
      fireEvent.click(restore)
      f.doc.flush()
    })
    expect(f.doc.get(f.id)?.params?.output).toBe(expected)
    if (next) expect(next.doc.get(next.id)?.params?.output).toBe('invalid-other')
    f.unmount()
  },
)

it('可以恢复当前损坏节点的默认值', async () => {
  const f = setup('invalid-original')
  await f.user.click(await screen.findByRole('button', { name: '恢复默认参数' }))
  expect(f.doc.get(f.id)?.params).toEqual(MotionParams.parse({}))
  f.unmount()
})

it.each([
  '当前运行',
  '关闭面板',
  '同 ID 换节点',
  '切换画布',
  '画布 ID 变化',
  '换任务',
  '已结束',
] as const)('%s时取消只发送给按钮对应的在跑任务', async (change) => {
  const f = setup()
  const cancel = vi.spyOn(api, 'cancelNode').mockResolvedValue()
  act(() => {
    writeRun(f.doc, f.id, { id: 'render-A', status: 'running', at: 1 })
    f.doc.flush()
  })
  const button = await screen.findByRole('button', { name: '取消渲染' })
  act(() => {
    if (change === '关闭面板') useCanvas.getState().openMotion(null)
    if (change === '同 ID 换节点') f.doc.elementMaps.set(f.id, f.doc.mutable(f.id)!.clone())
    if (change === '切换画布') fixture(f.id, 'other-canvas')
    if (change === '画布 ID 变化') useCanvas.getState().setCanvasId('other-canvas')
    if (change === '换任务') writeRun(f.doc, f.id, { id: 'render-B', status: 'queued', at: 2 })
    if (change === '已结束') writeRun(f.doc, f.id, { id: 'render-A', status: 'succeeded', at: 2 })
    fireEvent.click(button)
    f.doc.flush()
  })
  expect(cancel.mock.calls).toEqual(
    change === '当前运行' ? [['canvas', f.id, { runId: 'render-A' }]] : [],
  )
  f.unmount()
})

function addCandidateWithSource(f: ReturnType<typeof setup>) {
  act(() => {
    addResults(
      f.doc,
      f.id,
      [
        {
          id: 'candidate',
          runId: 'render-A',
          port: 'video',
          at: 1,
          value: {
            type: 'video',
            assetId: 'a'.repeat(64),
            compositionSource: {
              version: 1,
              manifestAssetId: 'b'.repeat(64),
              bundleAssetId: 'c'.repeat(64),
              dependencyAssetIds: [],
              rendererIdentity: 'hyperframes:test',
            },
          },
        },
      ],
      { adopt: false },
    )
    f.doc.flush()
  })
}

it('删除候选后，旧按钮不能采用、回看或读取该候选的源工程', async () => {
  const f = setup()
  const fetch = mockFetch(() => Response.json({ params: MotionParams.parse({}) }))
  addCandidateWithSource(f)
  const adopt = await screen.findByRole('button', { name: '采用' })
  const view = screen.getByRole('button', { name: '回看' })
  const source = screen.getByRole('button', { name: '查看源版本' })
  const download = screen.getByRole('link', { name: '下载源工程' })
  act(() => {
    removeResults(f.doc, [{ elementId: f.id, resultId: 'candidate' }])
    fireEvent.click(adopt)
    fireEvent.click(view)
    fireEvent.click(source)
    expect(fireEvent.click(download)).toBe(false)
  })
  expect(f.doc.get(f.id)?.adopted).not.toBe('candidate')
  expect(useCanvas.getState().viewer).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
  f.unmount()
})

it.each(['读取期间', '读取完成后'] as const)(
  '%s删除候选，过期的源工程不能继续编辑',
  async (when) => {
    const f = setup()
    addCandidateWithSource(f)
    let respond!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => {
      respond = resolve
    })
    const fetch = mockFetch(() => pending)
    await f.user.click(await screen.findByRole('button', { name: '查看源版本' }))
    expect(fetch).toHaveBeenCalledOnce()
    const remove = () => {
      removeResults(f.doc, [{ elementId: f.id, resultId: 'candidate' }])
      f.doc.flush()
    }
    await act(async () => {
      if (when === '读取期间') remove()
      respond(Response.json({ params: MotionParams.parse({}) }))
    })
    if (when === '读取期间') {
      expect(screen.queryByText('正在查看候选源版本')).toBeNull()
    } else {
      const copy = await screen.findByRole<HTMLButtonElement>('button', { name: '从此版继续编辑' })
      expect(copy.disabled).toBe(false)
      act(remove)
      expect(copy.disabled).toBe(true)
    }
    f.unmount()
  },
)

it('同帧关闭重开会中止旧源工程读取，迟到的响应不会打开历史版本', async () => {
  const f = setup()
  addCandidateWithSource(f)
  let respond!: (response: Response) => void
  let signal!: AbortSignal
  mockFetch((request) => {
    signal = request.signal
    return new Promise<Response>((resolve) => {
      respond = resolve
    })
  })
  await f.user.click(await screen.findByRole('button', { name: '查看源版本' }))
  act(() => {
    useCanvas.getState().openMotion(null)
    useCanvas.getState().openMotion(f.id)
  })
  expect(signal.aborted).toBe(true)
  await act(async () => respond(Response.json({ params: MotionParams.parse({}) })))
  expect(screen.queryByText('正在查看候选源版本')).toBeNull()
  expect(
    (await screen.findByRole<HTMLButtonElement>('button', { name: '查看源版本' })).disabled,
  ).toBe(false)
  f.unmount()
})

it('真实SDK编辑一次提交，撤销重做保持唯一历史，未渲染不产生候选', async () => {
  const f = setup()
  const title = await screen.findByRole('textbox', { name: '标题文案' })
  await waitFor(() => expect((title as HTMLInputElement).disabled).toBe(false))
  await f.user.clear(title)
  await f.user.type(title, '测试标题')
  expect(f.doc.get(f.id)!.params!.overrides).toEqual({})
  await f.user.tab()
  await waitFor(() =>
    expect(f.doc.get(f.id)!.params!.overrides).toMatchObject({ 'hf-title.text': '测试标题' }),
  )
  act(() => f.doc.flush())
  await f.user.click(screen.getByRole('button', { name: '撤销动态合成编辑' }))
  act(() => f.doc.flush())
  expect(f.doc.get(f.id)!.params!.overrides).toEqual({})
  await f.user.click(screen.getByRole('button', { name: '重做动态合成编辑' }))
  act(() => f.doc.flush())
  expect(f.doc.get(f.id)!.params!.overrides).toMatchObject({ 'hf-title.text': '测试标题' })
  expect(f.doc.get(f.id)!.results ?? []).toEqual([])
  f.unmount()
  await act(async () => {})
})

it.each(['关闭再打开', '同帧关闭再打开', '参数损坏后修复'] as const)(
  '%s时，原会话等待 SDK 的字段提交不能覆盖新会话',
  async (change) => {
    const f = setup()
    const title = await screen.findByRole<HTMLInputElement>('textbox', { name: '标题文案' })
    await waitFor(() => expect(title.disabled).toBe(false))
    const open = sdk.openMotionDocument
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const delayed = vi.spyOn(sdk, 'openMotionDocument').mockImplementationOnce(async (params) => {
      const document = await open(params)
      await pending
      return document
    })
    cleanup.push(() => delayed.mockRestore())
    fireEvent.change(title, { target: { value: '旧会话' } })
    fireEvent.blur(title)
    expect(delayed).toHaveBeenCalledOnce()
    const first = delayed.mock.results[0]!.value

    if (change === '参数损坏后修复') {
      act(() => {
        setParam(f.doc, f.id, 'output', 'invalid')
        f.doc.flush()
      })
      await f.user.click(await screen.findByRole('button', { name: '恢复默认参数' }))
      act(() => f.doc.flush())
    } else if (change === '同帧关闭再打开') {
      act(() => {
        useCanvas.getState().openMotion(null)
        useCanvas.getState().openMotion(f.id)
      })
    } else {
      await f.user.click(screen.getByRole('button', { name: '关闭' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      act(() => useCanvas.getState().openMotion(f.id))
    }
    const next = await screen.findByRole<HTMLInputElement>('textbox', { name: '标题文案' })
    await waitFor(() => expect(next.disabled).toBe(false))
    if (change === '同帧关闭再打开') {
      act(() => {
        setParam(f.doc, f.id, 'overrides', { 'hf-title.text': '新会话' })
        f.doc.flush()
      })
    } else {
      fireEvent.change(next, { target: { value: '新会话' } })
      fireEvent.blur(next)
    }
    const read = () => f.doc.get(f.id)?.params?.overrides
    await waitFor(() => expect(read()).toEqual({ 'hf-title.text': '新会话' }))
    await act(async () => {
      release()
      await first
    })
    expect(read()).toEqual({ 'hf-title.text': '新会话' })
    expect(next).not.toBe(title)
    f.unmount()
  },
)

it('透明WebM输出持久到文档；只读拒绝格式/渲染/采用并清除未提交字段草稿', async () => {
  const f = setup()
  const format = await screen.findByRole('combobox', { name: '动态合成输出格式' })
  await f.user.click(format)
  await f.user.click(screen.getByRole('option', { name: '透明 WebM（叠加素材）' }))
  expect(f.doc.get(f.id)!.params!.output).toBe('transparent-webm')
  const title = screen.getByRole('textbox', { name: '标题文案' }) as HTMLInputElement
  await waitFor(() => expect(title.disabled).toBe(false))
  const original = title.value
  await f.user.clear(title)
  await f.user.type(title, '不保存的草稿')
  f.readonly(true)
  expect(title.closest('fieldset')!.disabled).toBe(true)
  expect(title.value).toBe(original)
  expect((format as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', { name: '渲染为候选' }) as HTMLButtonElement).disabled).toBe(
    true,
  )
  f.readonly(false)
  expect(title.value).toBe(original)
  act(() => {
    addResults(
      f.doc,
      f.id,
      [
        {
          id: 'candidate',
          runId: 'run',
          port: 'video',
          at: 1,
          value: { type: 'video', assetId: 'a'.repeat(64) },
        },
      ],
      { adopt: false },
    )
    f.doc.flush()
  })
  const adopt = screen.getByRole('button', { name: '采用' })
  f.readonly(true)
  expect((adopt as HTMLButtonElement).disabled).toBe(true)
  f.readonly(false)
  await f.user.click(adopt)
  expect(f.doc.get(f.id)!.adopted).toBe('candidate')
  f.unmount()
  await act(async () => {})
})
