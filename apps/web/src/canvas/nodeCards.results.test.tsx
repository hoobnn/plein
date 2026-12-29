// @vitest-environment happy-dom
import {
  adoptResultManually,
  createElement,
  deleteElements,
  primaryResult,
  recordCreativeReview,
  setResults,
  type NodeResult,
} from '@plein/doc'
import { openDoc, syncPeer } from '@plein/doc/testing'
import { sequenceNode } from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { mediaTestEngine } from '../shell/media-tools/testEngine'
import { useCatalog } from '../stores/catalog'
import { renderApp, resetStoreAfterEach } from '../testing/render'
import { NodeCards } from './nodeCards'

resetStoreAfterEach(useCatalog)
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function video(id: string): NodeResult {
  return { id, port: 'video', at: 1, runId: id, value: { type: 'video', assetId: id } }
}

function setup() {
  useCatalog.setState({
    catalog: {
      plugins: [],
      providers: [],
      defaultModels: {},
      templates: [],
      prompts: [],
      nodes: [{ ...describeNode(sequenceNode, 'plein/core'), executable: true }],
    },
  })
  const doc = openDoc()
  const id = createElement(doc, {
    kind: 'node',
    nodeType: sequenceNode.type,
    x: 0,
    y: 0,
    w: 320,
    h: 180,
    ports: { inputs: [], outputs: [{ id: 'video', label: '成片', type: 'video' }] },
    adopted: 'a',
    results: [video('a'), video('b')],
  })
  doc.flush()
  const engine = mediaTestEngine(doc)
  Object.assign(engine, { highDetail: true, visibleIds: [id] })
  const off = doc.subscribe((change) => engine.scene.apply(change))
  const { container } = renderApp(<div />)
  const cards = new NodeCards(engine, container, {
    canvasId: null,
    play: vi.fn(),
    run: vi.fn(),
    cancel: vi.fn(),
    applyPreset: vi.fn(),
    thumbUrl: () => '',
  })
  cleanups.push(() => {
    cards.destroy()
    off()
    doc.destroy()
    doc.ydoc.destroy()
  })
  return {
    doc,
    id,
    container,
    play: () => container.querySelector('button[aria-label="播放成片"]'),
    count: () => container.querySelector('.plein-node-count')!.textContent,
    sync() {
      doc.flush()
      cards.sync()
    },
  }
}

it('并发采用与判废合并后立即撤下播放入口和候选序号，重新采用其他候选后恢复', () => {
  const { doc, id, container, play, count, sync } = setup()
  const peer = openDoc()
  cleanups.push(() => {
    peer.destroy()
    peer.ydoc.destroy()
  })
  syncPeer(doc.ydoc, peer.ydoc)
  expect(adoptResultManually(doc, id, 'b')).toBe(true)
  expect(
    recordCreativeReview(peer, id, {
      target: { kind: 'video', assetId: 'b', resultId: 'b' },
      status: 'rejected',
    }),
  ).toBe(true)
  sync()
  expect(play()).toBeTruthy()
  expect(count()).toBe('2/2')

  syncPeer(peer.ydoc, doc.ydoc)
  sync()
  expect(doc.get(id)!.adopted).toBe('b')
  expect(primaryResult(doc.get(id)!)).toBeUndefined()
  expect(play()).toBeNull()
  expect(count()).toBe('待采用 · 2')
  expect(container.querySelector('.plein-node-body')!.textContent).toContain('查看候选')

  expect(adoptResultManually(doc, id, 'a')).toBe(true)
  sync()
  expect(play()).toBeTruthy()
  expect(count()).toBe('1/2')
})

it('审片备注不重建播放按钮，同数候选次序变化仍更新采用序号', () => {
  const { doc, id, play, count, sync } = setup()
  setResults(doc, id, [video('a'), video('b'), video('c')])
  expect(adoptResultManually(doc, id, 'b')).toBe(true)
  sync()
  const before = play()
  expect(before).toBeTruthy()
  expect(count()).toBe('2/3')
  expect(
    recordCreativeReview(doc, id, {
      target: { kind: 'video', assetId: 'b', resultId: 'b' },
      status: 'usable',
      note: '可用',
    }),
  ).toBe(true)
  sync()
  expect(play()).toBe(before)
  setResults(doc, id, [video('a'), video('c'), video('b')])
  sync()
  expect(count()).toBe('3/3')
})

it('选中的素材变回原节点后重新显示正文和播放入口', () => {
  const { doc, id, container, play, sync } = setup()
  const body = container.querySelector<HTMLElement>('.plein-node-body')!
  doc.mutable(id)!.set('kind', 'video')
  sync()
  expect(body.hidden).toBe(true)
  expect(play()).toBeNull()
  expect(container.querySelector('.plein-node')!.getAttribute('title')).toBe('')
  doc.mutable(id)!.set('kind', 'node')
  sync()
  expect(body.hidden).toBe(false)
  expect(play()).toBeTruthy()
})

it('删除已选元素时，即使可见集合还未更新，也立即移除卡片', () => {
  const { doc, id, container, play, sync } = setup()
  expect(play()).toBeTruthy()
  deleteElements(doc, [id])
  sync()
  expect(container.querySelector('.plein-node')).toBeNull()
})
