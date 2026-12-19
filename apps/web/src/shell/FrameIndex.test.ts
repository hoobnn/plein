import type { Engine } from '@plein/canvas-core'
import { describe, expect, it } from 'vite-plus/test'
import { frameIndexEntries } from './FrameIndex'

function fakeEngine(
  elements: Record<string, { kind: string; name?: string }>,
  children: Record<string, string[]>,
) {
  return {
    scene: {
      children: (parent: string | null) => children[parent ?? 'root'] ?? [],
      get: (id: string) => elements[id],
    },
  } as unknown as Engine
}

describe('frameIndexEntries', () => {
  it('keeps frame hierarchy and counts only media or node elements', () => {
    const engine = fakeEngine(
      {
        outer: { kind: 'frame', name: '第一幕' },
        inner: { kind: 'frame', name: '镜头组' },
        image: { kind: 'image' },
        text: { kind: 'markdown' },
        outside: { kind: 'video' },
      },
      {
        root: ['outside', 'outer'],
        outer: ['image', 'inner'],
        inner: ['text'],
      },
    )

    expect(frameIndexEntries(engine, null)).toEqual([
      { id: 'outer', title: '第一幕', depth: 0, elementCount: 2 },
      { id: 'inner', title: '镜头组', depth: 1, elementCount: 1 },
    ])
  })

  it('uses the frame fallback title when a frame is unnamed', () => {
    const engine = fakeEngine({ frame: { kind: 'frame' } }, { root: ['frame'], frame: [] })
    expect(frameIndexEntries(engine, null)[0]?.title).toBe('分组')
  })

  it('skips missing scene elements without breaking the index', () => {
    const engine = fakeEngine(
      { frame: { kind: 'frame', name: '可用分组' } },
      { root: ['gone', 'frame'] },
    )
    expect(frameIndexEntries(engine, null)).toEqual([
      { id: 'frame', title: '可用分组', depth: 0, elementCount: 0 },
    ])
  })
})
