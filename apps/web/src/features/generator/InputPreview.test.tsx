// @vitest-environment happy-dom
import { StrictMode } from 'react'
import type { Engine } from '@plein/canvas-core'
import {
  addResults,
  adoptResult,
  connect,
  createElement,
  deleteElements,
  type PleinDoc,
  moveElements,
  setParam,
  videoAssetOf,
  writeRun,
} from '@plein/doc'
import { box, openDoc, node as makeNode } from '@plein/doc/testing'
import type { PreparedInput } from '@plein/protocol'
import { PREPARED_INPUT_VERSION } from '@plein/protocol'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { act, renderApp, screen } from '../../testing/render'
import { mockFetch } from '../../testing/fetch'
import type { NodeInfo } from '../../canvas/nodes'
import { InputPreview, useInputPreview } from './InputPreview'

const docs: PleinDoc[] = []
afterEach(() => docs.splice(0).forEach((doc) => doc.destroy()))
const prepared = (nodeId: string, extra: Partial<PreparedInput> = {}): PreparedInput => ({
  v: PREPARED_INPUT_VERSION,
  nodeId,
  nodeType: 'test',
  preparedAt: 1,
  status: 'ready',
  params: {},
  inputs: {},
  refs: [],
  notices: [],
  blocked: [],
  ...extra,
})
const definition = {
  paramsSchema: {
    properties: {
      mode: { title: '生成模式', labels: { image: '图生视频', text: '文生视频' } },
      audio: { title: '生成音频' },
    },
  },
} as unknown as NodeInfo
function fixture() {
  const doc = openDoc()
  docs.push(doc)
  const id = createElement(doc, makeNode({ name: '输入节点' }))
  doc.flush()
  return { doc, id, engine: { doc } as Engine }
}
function Harness({
  engine,
  id,
  canvas = 'canvas',
}: {
  engine: Engine
  id: string
  canvas?: string | null
}) {
  const preview = useInputPreview(engine, canvas, id)
  return (
    <>
      <InputPreview
        engine={engine}
        el={engine.doc.get(id)!}
        node={definition}
        {...preview}
        onRetry={preview.retry}
      />
      <output data-testid="stale">{String(preview.stale)}</output>
      <button
        type="button"
        onClick={() => preview.setData(prepared(id, { prompt: '提交返回的新输入' }))}
      >
        提交回执
      </button>
    </>
  )
}
const advance = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))

it('抽帧续镜跟随未直连前镜的采用、切回和删除，前镜草稿不触发重读', async () => {
  vi.useFakeTimers()
  const doc = openDoc()
  docs.push(doc)
  const parent = createElement(
    doc,
    makeNode({
      nodeType: 'plein/video',
      ports: { inputs: [], outputs: [{ id: 'video', type: 'video', label: '视频' }] },
    }),
  )
  addResults(
    doc,
    parent,
    ['a', 'b'].map((id) => ({
      id,
      runId: id,
      port: 'video',
      at: 1,
      value: { type: 'video', assetId: id },
    })),
  )
  const image = createElement(doc, box({ assetId: 'frame' }))
  const next = createElement(
    doc,
    makeNode({
      nodeType: 'plein/video',
      ports: { inputs: [{ id: 'images', type: 'image', label: '图片' }], outputs: [] },
      params: {
        mode: 'image',
        continuesFrom: { elementId: parent, assetId: 'a', frameAssetId: 'frame', at: 2 },
      },
    }),
  )
  connect(doc, [image, 'image'], [next, 'images'])
  doc.flush()
  const requests = mockFetch(() =>
    Response.json(
      prepared(
        next,
        videoAssetOf(doc.get(parent)) === 'b'
          ? { status: 'blocked', blocked: [{ code: 'prepare_failed', message: '前镜视频已更新' }] }
          : {},
      ),
    ),
  )
  renderApp(<Harness engine={{ doc } as Engine} id={next} />)
  await advance()
  const change = async (edit: () => void) => {
    act(() => {
      edit()
      doc.flush()
    })
    await advance(400)
  }
  await change(() => setParam(doc, parent, 'prompt', '未提交的草稿'))
  expect(requests).toHaveBeenCalledTimes(1)
  await change(() => adoptResult(doc, parent, 'b'))
  expect(screen.getByText('不会提交')).toBeTruthy()
  await change(() => adoptResult(doc, parent, 'a'))
  expect(screen.queryByText('不会提交')).toBeNull()
  expect(screen.getByTestId('stale').textContent).toBe('false')
  await change(() => deleteElements(doc, [parent]))
  expect(requests).toHaveBeenCalledTimes(4)
})

it('本地序列显示本地处理，模型节点未选模型仍保留提示', () => {
  const { engine, doc, id } = fixture()
  const renderPreview = (nodeType: string) => (
    <InputPreview
      engine={engine}
      el={doc.get(id)!}
      node={definition}
      data={prepared(id, { nodeType })}
      loading={false}
      error={null}
      onRetry={() => {}}
    />
  )
  const view = renderApp(renderPreview('plein/sequence'))
  expect(screen.getByRole('button', { name: /实际输入 本地处理/ })).toBeTruthy()
  view.rerender(renderPreview('plein/video'))
  expect(screen.getByRole('button', { name: /实际输入 未选模型/ })).toBeTruthy()
})

it('单节点实际输入显示模型费用估算，并在展开后说明账单口径', async () => {
  const { engine, doc, id } = fixture()
  const { user } = renderApp(
    <InputPreview
      engine={engine}
      el={doc.get(id)!}
      node={definition}
      data={prepared(id, {
        model: { ref: 'mock:image', provider: 'mock', title: 'Mock 图片' },
        price: { amount: 0.5, currency: 'CNY' },
      })}
      loading={false}
      error={null}
      onRetry={() => {}}
    />,
  )
  expect(
    screen.getByRole('button', { name: /实际输入 Mock 图片 · 配置估算 0.5 CNY \/ 次/ }),
  ).toBeTruthy()
  await user.click(screen.getByRole('button', { name: /实际输入/ }))
  expect(screen.getByText('配置估算 0.5 CNY / 次')).toBeTruthy()
  expect(screen.getByText('实际扣费以平台账单为准')).toBeTruthy()
})

it('StrictMode 首次立即读取，文档连续变化防抖，失败可重试且不提交生成', async () => {
  vi.useFakeTimers()
  const { engine, doc, id } = fixture()
  let failing = true
  const methods: string[] = []
  const requests = mockFetch((request) => {
    methods.push(request.method)
    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/input'))
      return failing
        ? Response.json({ message: '输入服务暂不可用' }, { status: 503 })
        : Response.json(prepared(id, { prompt: '雨后的天台' }))
  })
  const { user } = renderApp(
    <StrictMode>
      <Harness engine={engine} id={id} />
    </StrictMode>,
  )
  await advance()
  expect(screen.getByRole('alert').textContent).toContain('输入服务暂不可用')
  expect(requests).toHaveBeenCalledTimes(1)
  failing = false
  await user.click(screen.getByRole('button', { name: '重新读取实际输入' }))
  await advance(399)
  expect(requests).toHaveBeenCalledTimes(1)
  await advance(1)
  await user.click(screen.getByRole('button', { name: /实际输入/ }))
  expect(screen.getByText('雨后的天台')).toBeTruthy()
  for (const prompt of ['a', 'ab', 'abc']) {
    act(() => {
      setParam(doc, id, 'prompt', prompt)
      doc.flush()
    })
    await advance(100)
  }
  expect(requests).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('stale').textContent).toBe('true')
  await advance(300)
  expect(requests).toHaveBeenCalledTimes(3)
  expect(methods).toEqual(['POST', 'POST', 'POST'])
})

it('首次计时触发前连续改动只读取最新版本，不重复请求或退回防抖等待', async () => {
  vi.useFakeTimers()
  const { engine, doc, id } = fixture()
  const requests = mockFetch((request) => {
    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/input'))
      return Response.json(prepared(id, { prompt: String(doc.get(id)!.params?.prompt) }))
  })
  const { user } = renderApp(
    <StrictMode>
      <Harness engine={engine} id={id} />
    </StrictMode>,
  )
  for (const prompt of ['a', 'ab', 'abc'])
    act(() => {
      setParam(doc, id, 'prompt', prompt)
      doc.flush()
    })
  expect(requests).not.toHaveBeenCalled()
  await advance()
  expect(requests).toHaveBeenCalledOnce()
  expect(screen.getByTestId('stale').textContent).toBe('false')
  await user.click(screen.getByRole('button', { name: /实际输入/ }))
  expect(screen.getByText('abc')).toBeTruthy()
  await advance(400)
  expect(requests).toHaveBeenCalledOnce()
})

it('失败保留上次输入但不显示旧阻断，新的提交回执取消在途预览且不被覆盖', async () => {
  vi.useFakeTimers()
  const { engine, doc, id } = fixture()
  let mode: 'initial' | 'fail' | 'pending' = 'initial'
  let release!: (response: Response) => void
  let signal!: AbortSignal
  mockFetch((request) => {
    if (!new URL(request.url).pathname.endsWith('/input')) return
    if (mode === 'initial')
      return Response.json(
        prepared(id, {
          prompt: '旧输入',
          blocked: [{ code: 'prepare_failed', message: '缺少必需参考' }],
        }),
      )
    if (mode === 'fail') return Response.json({ message: '刷新失败' }, { status: 503 })
    signal = request.signal
    return new Promise<Response>((resolve) => {
      release = resolve
    })
  })
  const { user } = renderApp(<Harness engine={engine} id={id} />)
  await advance()
  await user.click(screen.getByRole('button', { name: /实际输入/ }))
  expect(screen.getByText('不会提交')).toBeTruthy()
  mode = 'fail'
  act(() => {
    setParam(doc, id, 'prompt', '新输入')
    doc.flush()
  })
  await advance(400)
  expect(screen.getByRole('alert').textContent).toContain('上次读取的输入')
  expect(screen.queryByText('不会提交')).toBeNull()
  expect(screen.queryByText('缺少必需参考')).toBeNull()
  expect(screen.getByText('旧输入')).toBeTruthy()
  mode = 'pending'
  await user.click(screen.getByRole('button', { name: '重新读取实际输入' }))
  await advance(400)
  await user.click(screen.getByRole('button', { name: '提交回执' }))
  expect(signal.aborted).toBe(true)
  await act(async () => release(Response.json(prepared(id, { prompt: '迟到旧输入' }))))
  expect(screen.getByText('提交返回的新输入')).toBeTruthy()
  expect(screen.queryByText('迟到旧输入')).toBeNull()
})

it('换节点立即读取并取消旧请求，离开画布清除加载状态', async () => {
  vi.useFakeTimers()
  const { engine, doc, id } = fixture()
  const other = createElement(doc, makeNode())
  const pending: Array<{ signal: AbortSignal; resolve(response: Response): void }> = []
  mockFetch((request) =>
    new URL(request.url).pathname.endsWith('/input')
      ? new Promise<Response>((resolve) => pending.push({ signal: request.signal, resolve }))
      : undefined,
  )
  const view = renderApp(<Harness engine={engine} id={id} />)
  await advance()
  view.rerender(<Harness engine={engine} id={other} />)
  await advance()
  expect(pending).toHaveLength(2)
  expect(pending[0]!.signal.aborted).toBe(true)
  await act(async () => {
    pending[0]!.resolve(Response.json(prepared(id)))
    pending[1]!.resolve(Response.json(prepared(other, { prompt: '新节点' })))
  })
  view.rerender(<Harness engine={engine} id={other} canvas={null} />)
  expect(screen.queryByTestId('input-preview')).toBeNull()
})

it('同一资产来自两个节点时保留两个顺序项，参数显示标签与布尔文案', async () => {
  const { engine, doc, id } = fixture()
  const first = createElement(doc, makeNode({ name: '循环开场' }))
  const last = createElement(doc, makeNode({ name: '循环结束' }))
  const data = prepared(id, {
    params: { mode: 'image', audio: false },
    inputs: {
      images: [
        { type: 'image', assetId: 'shared', source: first },
        { type: 'image', assetId: 'shared', source: last },
      ],
    },
  })
  const errors = vi.spyOn(console, 'error')
  const view = renderApp(
    <InputPreview
      engine={engine}
      el={doc.get(id)!}
      node={definition}
      data={data}
      loading={false}
      error={null}
      onRetry={() => {}}
    />,
  )
  await view.user.click(screen.getByRole('button', { name: /实际输入/ }))
  // 送入顺序不再在这里重复列图：看顶部的参考素材区，这里只留张数与参数。
  expect(screen.getByRole('button', { name: /实际输入/ }).textContent).toContain('2 张参考图')
  expect(screen.queryAllByRole('figure')).toHaveLength(0)
  expect(screen.getByText('生成模式 图生视频')).toBeTruthy()
  expect(screen.getByText('生成音频 关闭')).toBeTruthy()
  view.rerender(
    <InputPreview
      engine={engine}
      el={doc.get(id)!}
      node={definition}
      data={{ ...data, params: { mode: 'text', audio: true } }}
      loading={false}
      error={null}
      onRetry={() => {}}
    />,
  )
  expect(screen.getByText('生成模式 文生视频')).toBeTruthy()
  expect(screen.getByText('生成音频 开启')).toBeTruthy()
  expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([])
})

it('无关节点的进度与布局不打断预览，只有本节点输入变化才重取', async () => {
  vi.useFakeTimers()
  const { engine, doc, id } = fixture()
  const other = createElement(doc, makeNode({ name: '别的节点' }))
  doc.flush()
  const requests = mockFetch((request) =>
    request.method === 'POST' && new URL(request.url).pathname.endsWith('/input')
      ? Response.json(prepared(id, { prompt: '稳定输入' }))
      : undefined,
  )
  renderApp(<Harness engine={engine} id={id} />)
  await advance()
  expect(requests).toHaveBeenCalledOnce()
  expect(screen.getByTestId('stale').textContent).toBe('false')

  // 无关节点移动、进度写回，以及本节点自己挪位置：都不影响实际输入
  act(() => {
    moveElements(doc, [other], 400, 300)
    moveElements(doc, [id], 60, 40)
    writeRun(doc, other, { id: 'run-other', status: 'running', at: 1, progress: 0.5 })
    doc.flush()
  })
  await advance(1000)
  expect(requests).toHaveBeenCalledOnce()
  expect(screen.getByTestId('stale').textContent).toBe('false')
  expect((screen.getByRole('button', { name: /实际输入/ }) as HTMLButtonElement).disabled).toBe(
    false,
  )

  // 本节点提示词变了：预览过期，防抖后重取
  act(() => {
    setParam(doc, id, 'prompt', '新的输入')
    doc.flush()
  })
  expect(screen.getByTestId('stale').textContent).toBe('true')
  await advance(400)
  expect(requests).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('stale').textContent).toBe('false')
})

it('提交回执在防抖计时中抵达时，不再发起已经过时的预览请求', async () => {
  vi.useFakeTimers()
  const { engine, doc, id } = fixture()
  const fetch = mockFetch((request) =>
    new URL(request.url).pathname.endsWith('/input') ? Response.json(prepared(id)) : undefined,
  )
  const { user } = renderApp(<Harness engine={engine} id={id} />)
  await advance()
  act(() => {
    setParam(doc, id, 'prompt', '更新输入')
    doc.flush()
  })
  await user.click(screen.getByRole('button', { name: '提交回执' }))
  await advance(400)
  expect(fetch).toHaveBeenCalledOnce()
  expect(screen.getByTestId('input-preview').getAttribute('aria-busy')).toBe('false')
})

it('有效参数里的嵌套选项可展开查看，只显示实际用的模型且不出现 [object Object]', async () => {
  const { engine, doc, id } = fixture()
  const { user } = renderApp(
    <InputPreview
      engine={engine}
      el={doc.get(id)!}
      node={definition}
      data={prepared(id, {
        model: { ref: 'p/mock:image', provider: 'p/mock', title: 'Mock 图片' },
        params: {
          mode: 'image',
          options: {
            'p/mock:image': { quality: 'high', seed: 7, watermark: false },
            'p/other:model': { unused: true },
          },
        },
      })}
      loading={false}
      error={null}
      onRetry={() => {}}
    />,
  )
  await user.click(screen.getByRole('button', { name: /实际输入/ }))
  const summary = screen.getByText(/options/, { selector: 'summary' })
  expect(summary.textContent).toContain('3 项')
  await user.click(summary)
  expect(screen.getByText('quality')).toBeTruthy()
  expect(screen.getByText('high')).toBeTruthy()
  expect(screen.getByText('seed')).toBeTruthy()
  expect(screen.getByText('7')).toBeTruthy()
  expect(screen.getByText('关闭')).toBeTruthy()
  expect(screen.queryByText('unused')).toBeNull()
  expect(screen.queryByText('[object Object]')).toBeNull()
})

it('引用绑定的内部键不渲染成有效参数', async () => {
  const { engine, doc, id } = fixture()
  const { user } = renderApp(
    <InputPreview
      engine={engine}
      el={doc.get(id)!}
      node={definition}
      data={prepared(id, {
        params: {
          mode: 'image',
          [`referenceNameBinding:${encodeURIComponent('风格')}:source-1`]: { source: 'source-1' },
          'referenceBinding:风格:source-1': { source: 'source-1' },
          referenceBindings: { 风格: { source: 'source-1' } },
        },
      })}
      loading={false}
      error={null}
      onRetry={() => {}}
    />,
  )
  await user.click(screen.getByRole('button', { name: /实际输入/ }))
  expect(screen.getByText(/生成模式/)).toBeTruthy()
  expect(screen.queryByText(/referenceNameBinding/)).toBeNull()
  expect(screen.queryByText(/referenceBinding/)).toBeNull()
})

it('折叠时展示字符数，说明收在字符右侧的可聚焦标记中', async () => {
  const { engine, doc, id } = fixture()
  const { user } = renderApp(
    <InputPreview
      engine={engine}
      el={doc.get(id)!}
      node={definition}
      data={prepared(id, { prompt: '景'.repeat(7001), promptLimit: 7000 })}
      loading={false}
      error={null}
      onRetry={() => {}}
    />,
  )
  expect(screen.getByRole('button', { name: /最终提示词 7001 \/ 7000 字符/ })).toBeTruthy()
  expect(screen.queryByText(/上游文本及分隔符/)).toBeNull()
  await user.tab()
  await user.tab()
  expect(document.activeElement).toBe(screen.getByRole('note', { name: '提示词字符说明' }))
  expect((await screen.findByRole('tooltip')).textContent).toContain('上游文本及分隔符')
  expect(screen.getByRole('tooltip').textContent).toContain('合计不得超过 7000 字符')
  expect(screen.getByRole('button', { name: /最终提示词/ }).getAttribute('aria-expanded')).toBe(
    'false',
  )
})
