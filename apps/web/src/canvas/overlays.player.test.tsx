// @vitest-environment happy-dom
import { Selection } from '@plein/canvas-core'
import { adoptResultManually, createElement, setResults } from '@plein/doc'
import { openDoc } from '@plein/doc/testing'
import { animaticNode, sequenceNode } from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import { expect, it, vi } from 'vite-plus/test'
import { renderApp, resetStoreAfterEach } from '../testing/render'
import { switchMode, useCanvas } from '../stores/canvas'
import { useCatalog } from '../stores/catalog'
import { mediaTestEngine } from '../shell/media-tools/testEngine'
import { CanvasOverlays } from './overlays'
import { NodeCards } from './nodeCards'

resetStoreAfterEach(useCatalog)

it('采用历史尾帧后仍播放同组视频，播放期间可切换主、副输出', () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  const doc = openDoc()
  const id = createElement(doc, {
    kind: 'node',
    nodeType: 'plein/video',
    x: 0,
    y: 0,
    w: 160,
    h: 90,
    ports: {
      inputs: [],
      outputs: [
        { id: 'video', label: '视频', type: 'video' },
        { id: 'lastFrame', label: '尾帧', type: 'image' },
      ],
    },
    results: [
      { id: 'new', port: 'video', runId: 'new', at: 2, value: { type: 'video', assetId: 'new' } },
      {
        id: 'old',
        port: 'video',
        runId: 'old',
        outputGroup: 'old',
        at: 1,
        value: { type: 'video', assetId: 'old' },
      },
      {
        id: 'tail',
        port: 'lastFrame',
        runId: 'old',
        outputGroup: 'old',
        at: 1,
        value: { type: 'image', assetId: 'tail' },
      },
    ],
  })
  const { container } = renderApp(<div />)
  const overlays = new CanvasOverlays(
    mediaTestEngine(doc),
    container,
    document.createElement('div'),
    { originalUrl: (id) => '/api/assets/' + id },
  )
  try {
    for (const choice of ['tail', 'new', 'tail']) {
      adoptResultManually(doc, id, choice)
      doc.flush()
      overlays.activate(id)
      overlays.sync()
      expect(overlays.activeId).toBe(id)
      expect(container.querySelector('video')!.getAttribute('src')).toBe(
        choice === 'tail' ? '/api/assets/old' : '/api/assets/new',
      )
    }
    // 已采用的尾帧失去同组视频时，不沿用旧视频或改播其他候选。
    const video = container.querySelector('video')!
    setResults(
      doc,
      id,
      doc.get(id)!.results!.filter((result) => result.id !== 'old'),
    )
    doc.flush()
    overlays.sync()
    expect(overlays.activeId).toBeNull()
    expect(video.getAttribute('src')).toBeNull()
  } finally {
    overlays.destroy()
    doc.destroy()
  }
})

it.each(
  [sequenceNode, animaticNode].flatMap((def) =>
    [false, true].map((selected) => ({ def, selected })),
  ),
)('播放 $def.title 时切到工作室释放媒体（预先选中 $selected）', ({ def, selected }) => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  const info = { ...describeNode(def, 'plein/core'), executable: true }
  useCatalog.setState({
    catalog: {
      plugins: [],
      providers: [],
      defaultModels: {},
      templates: [],
      prompts: [],
      nodes: [info],
    },
  })
  const doc = openDoc()
  const id = createElement(doc, {
    kind: 'node',
    nodeType: def.type,
    x: 0,
    y: 0,
    w: 320,
    h: 180,
    results: [
      { id: 'a', runId: 'r', at: 1, port: 'video', value: { type: 'video', assetId: 'a' } },
    ],
  })
  const engine = mediaTestEngine(doc)
  Object.assign(engine, { highDetail: true, visibleIds: [id], selection: new Selection() })
  if (selected) engine.selection.set([id])
  useCanvas.setState({ engine })
  const { container } = renderApp(<div />)
  const overlays = new CanvasOverlays(engine, container, document.createElement('div'), {
    originalUrl: (id) => '/api/assets/' + id,
  })
  const cards = new NodeCards(engine, container, {
    canvasId: null,
    play: (id) => overlays.activate(id),
    run: vi.fn(),
    cancel: vi.fn(),
    applyPreset: vi.fn(),
    thumbUrl: () => '',
  })
  try {
    container.querySelector<HTMLButtonElement>('button[aria-label^="播放"]')!.click()
    const video = container.querySelector('video')!
    expect(video.getAttribute('src')).toBe('/api/assets/a')
    expect(engine.selection.has(id)).toBe(selected)
    const before = [pause.mock.calls.length, load.mock.calls.length]
    switchMode('story')
    expect(overlays.activeId).toBeNull()
    expect(video.getAttribute('src')).toBeNull()
    expect([pause.mock.calls.length, load.mock.calls.length]).toEqual(before.map((n) => n + 1))
    overlays.activate(id)
    expect(container.querySelector('video')).toBeNull()
  } finally {
    cards.destroy()
    overlays.destroy()
    doc.destroy()
  }
})

it('采用或删除候选后切换播放器并释放旧媒体，进入序列时停止播放', () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  const doc = openDoc()
  const id = createElement(doc, {
    kind: 'node',
    nodeType: 'plein/video',
    x: 0,
    y: 0,
    w: 160,
    h: 90,
    adopted: 'a',
    results: ['a', 'b'].map((assetId, i) => ({
      id: assetId,
      runId: 'run',
      at: 2 - i,
      port: 'video',
      value: { type: 'video' as const, assetId },
    })),
  })
  const engine = mediaTestEngine(doc)
  const { container } = renderApp(<div />)
  const overlays = new CanvasOverlays(engine, container, document.createElement('div'), {
    originalUrl: (id) => `/api/assets/${id}`,
  })
  try {
    overlays.activate(id)
    const first = container.querySelector('video')!
    expect(first.getAttribute('src')).toBe('/api/assets/a')
    doc.mutable(id)!.set('adopted', 'b')
    doc.flush()
    overlays.sync()
    expect(first.getAttribute('src')).toBeNull()
    expect(container.querySelector('video')!.getAttribute('src')).toBe('/api/assets/b')
    expect(pause).toHaveBeenCalled()
    doc.mutable(id)!.set('adopted', undefined)
    setResults(
      doc,
      id,
      doc.get(id)!.results!.filter((result) => result.id !== 'b'),
    )
    doc.flush()
    overlays.sync()
    expect(container.querySelector('video')!.getAttribute('src')).toBe('/api/assets/a')
    const last = container.querySelector('video')!
    setResults(doc, id, [])
    doc.flush()
    overlays.sync()
    expect(container.querySelector('video')).toBeNull()
    expect(last.getAttribute('src')).toBeNull()
    doc.mutable(id)!.set('adopted', 'c')
    setResults(doc, id, [
      { id: 'c', runId: 'run', at: 3, port: 'video', value: { type: 'video', assetId: 'c' } },
    ])
    doc.flush()
    overlays.activate(id)
    const playing = container.querySelector('video')!
    useCanvas.setState({ sequence: id })
    expect(container.querySelector('video')).toBeNull()
    expect(playing.getAttribute('src')).toBeNull()
    overlays.activate(id)
    expect(container.querySelector('video')).toBeNull()
    expect([...doc.elements()]).toHaveLength(1)
  } finally {
    overlays.destroy()
    doc.destroy()
  }
})
