import type { Engine } from '@plein/canvas-core'
import { createElement, type NewElement, PleinDoc, scriptDocument, setText } from '@plein/doc'
import { afterEach, expect, it } from 'vite-plus/test'
import { useCanvas } from '../../stores/canvas'
import { advance, progressOf, useGuide } from './guide'

afterEach(() => {
  useGuide.setState(useGuide.getInitialState(), true)
  useCanvas.setState({ canvasId: null })
})

it('上一张画布的失败原因和跳过的步骤不带到另一张画布', () => {
  useGuide.setState({
    owner: 'canvas-a',
    error: { text: '密钥无效或没有权限', settings: true },
    skipped: new Set(['cast']),
  })
  const engine = { doc: new PleinDoc() } as unknown as Engine

  useCanvas.setState({ canvasId: 'canvas-a' })
  advance(engine, null, [], [])
  expect(useGuide.getState().error).not.toBeNull()

  useCanvas.setState({ canvasId: 'canvas-b' })
  advance(engine, null, [], [])
  expect(useGuide.getState()).toMatchObject({ owner: 'canvas-b', error: null })
  expect(useGuide.getState().skipped.size).toBe(0)
})

it('空剧本先提示写入，写好后才能拆分', () => {
  const doc = new PleinDoc()
  const engine = { doc } as unknown as Engine
  const progress = () => progressOf(engine, [], [], null, new Set())
  expect(progress()).toBeNull()
  const id = createElement(doc, { ...scriptDocument(), x: 0, y: 0 } as NewElement)
  setText(doc, id, '')
  expect(progress()).toMatchObject({ step: 'split', empty: true })
  setText(doc, id, '阿峥推开门。')
  expect(progress()?.step).toBe('split')
  expect(progress()?.empty).toBeUndefined()
})
