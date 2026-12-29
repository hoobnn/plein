// @vitest-environment happy-dom
import type { Engine } from '@plein/canvas-core'
import { adoptResultManually, createElement, currentResult, setResults } from '@plein/doc'
import { node, openDoc } from '@plein/doc/testing'
import { Shot } from '@plein/nodes'
import { expect, it, onTestFinished } from 'vite-plus/test'
import { useCanvas } from '../../stores/canvas'
import { mockResizeObserver } from '../../testing/browser'
import { mockFetch } from '../../testing/fetch'
import { act, fireEvent, renderApp, resetStoreAfterEach, screen } from '../../testing/render'
import { studioBoards } from './model'
import { useReview } from './review'
import { ShotsView } from './ShotsView'
import { type Stage, useStudio } from './store'

resetStoreAfterEach(useStudio)
resetStoreAfterEach(useReview)

function setup(stage: Stage, details = false) {
  mockResizeObserver()
  mockFetch((req) => {
    if (new URL(req.url).pathname.endsWith('/input')) return Response.json({})
  })
  const doc = openDoc()
  onTestFinished(() => doc.destroy())
  const engine = { doc } as Engine
  const shots = ['a', 'b'].map((id, i) =>
    Shot.parse({
      id,
      no: i + 1,
      description: i === 0 ? '雨夜' : '清晨',
      duration: 3,
      cuts: [
        { seconds: 1, text: '开始' },
        { seconds: 2, text: '结束' },
      ],
    }),
  )
  const storyboard = createElement(doc, node({ nodeType: 'plein/storyboard', params: { shots } }))
  const port = stage === 'image' ? 'images' : 'video'
  const source = createElement(
    doc,
    node({
      nodeType: 'plein/' + stage,
      params: { source: { storyboard, shot: 'a', role: stage } },
      ports: { inputs: [], outputs: [{ id: port, type: stage, label: '候选' }] },
    }),
  )
  setResults(
    doc,
    source,
    ['new', 'old'].map((id, i) => ({
      id,
      runId: id,
      port,
      at: 2 - i,
      value: { type: stage, assetId: id },
    })),
  )
  adoptResultManually(doc, source, 'old')
  doc.flush()
  const boards = studioBoards(engine)
  const [a, b] = boards[0]!.shots
  const canvasId = 'test'
  useStudio.setState({ wide: false, stage, shot: a!.key, details })
  useCanvas.setState({ canvasId, engine, mode: 'shots' })
  useReview.setState({ canvasId, seen: { [source]: 'old' } })
  const { user } = renderApp(<ShotsView engine={engine} boards={boards} subjects={[]} />)
  return {
    user,
    a: a!.key,
    b: b!.key,
    order: () => studioBoards(engine)[0]!.shots.map((s) => s.shot.id),
    adopted: () => currentResult(doc.get(source)!)?.id,
    seen: () => useReview.getState().seen[source],
  }
}

it.each([
  ['image', '{Enter}'],
  ['video', ' '],
] as const)('在 %s 版本按钮上按激活键只切换预览，不确认另一版', async (stage, key) => {
  const f = setup(stage)
  const old = screen.getByRole('button', { name: '第 1 版，已采用' })
  const latest = screen.getByRole('button', { name: '第 2 版' })
  expect(latest.getAttribute('aria-pressed')).toBe('true')
  act(() => old.focus())
  await f.user.keyboard(key)
  expect(old.getAttribute('aria-pressed')).toBe('true')
  expect(f.adopted()).toBe('old')
  expect(f.seen()).toBe('old')
  expect(useStudio.getState().wide).toBe(false)
})

it('回车激活另一镜的按钮时不确认当前镜头', async () => {
  const f = setup('image')
  const second = screen.getByRole('button', { name: /清晨/ })
  act(() => second.focus())
  await f.user.keyboard('{Enter}')
  expect(useStudio.getState().shot).toBe(f.b)
  expect(f.adopted()).toBe('old')
  expect(f.seen()).toBe('old')
})

it('从镜头列表用方向键切换版本后，仍可对比并按回车采用预览', async () => {
  const f = setup('image')
  const first = screen.getByRole('button', { name: /雨夜/ })
  act(() => first.focus())
  await f.user.keyboard('{ArrowRight}{ArrowLeft}c')
  expect(document.activeElement).toBe(screen.getByRole('region', { name: '镜头画面' }))
  expect(screen.getByText('当前查看')).toBeTruthy()
  expect(f.adopted()).toBe('old')
  await f.user.keyboard('{Enter}')
  expect(f.adopted()).toBe('new')
  expect(f.seen()).toBe('new')
})

it.each([false, true])('景别下拉框的方向键不切换或重排镜头（altKey=%s）', (altKey) => {
  const f = setup('video', true)
  const choice = screen.getByRole('combobox', { name: '分段 1 景别' })
  act(() => choice.focus())
  expect(choice.getAttribute('aria-expanded')).toBe('false')
  fireEvent.keyDown(choice, { key: 'ArrowDown', altKey })
  expect(useStudio.getState().shot).toBe(f.a)
  expect(f.order()).toEqual(['a', 'b'])
  expect(choice.getAttribute('aria-expanded')).toBe('true')
})

it('镜头列表仍可用方向键切镜和按 Alt 调整顺序', async () => {
  const f = setup('image')
  const first = screen.getByRole('button', { name: /雨夜/ })
  act(() => first.focus())
  await f.user.keyboard('{ArrowDown}')
  expect(useStudio.getState().shot).toBe(f.b)
  await f.user.keyboard('{Alt>}{ArrowUp}{/Alt}')
  expect(f.order()).toEqual(['b', 'a'])
})
