import { sequenceNode } from '@plein/nodes'
import { createDoc, createElement, splitSequenceInstance } from '@plein/doc'
import type { ComposeSpec, ExecutorContext } from '@plein/plugin-sdk'
import { expect, it, vi } from 'vite-plus/test'
import { coreServerPlugin } from './core'

const executor = coreServerPlugin.executors.find((e) => e.node.type === 'plein/sequence')!

it('同源的 100 个剪辑实例只发起一次探测，仍保留全部实例', async () => {
  const probe = vi.fn(async () => ({
    hasVideo: true,
    hasAudio: false,
    duration: 1.2,
    videoDuration: 1,
  }))
  const compose = vi.fn(async (_spec: { clips: unknown[] }) => ({
    assetId: 'film',
    mime: 'video/mp4',
  }))
  await executor.run({
    params: sequenceNode.params.parse({
      instanceVersion: 2,
      subtitles: false,
      clips: Array.from({ length: 100 }, (_, i) => ({
        clipInstanceId: 'cut-' + i,
        source: 'same',
        port: 'video',
        sound: 'native',
      })),
    }),
    inputs: {
      clips: [
        { type: 'video', kind: 'video', source: 'same', assetId: 'one', sourcePort: 'video' },
      ],
    },
    signal: new AbortController().signal,
    progress: vi.fn(),
    media: { probe, compose },
  } as unknown as ExecutorContext)
  expect(probe).toHaveBeenCalledOnce()
  expect(compose.mock.calls[0]![0].clips).toHaveLength(100)
})

it('自带声音的视频音轨略长于画面时照常导出，长度按画面算', async () => {
  const compose = vi.fn(async (_spec: { clips: Array<{ in: number; out?: number }> }) => ({
    assetId: 'film',
    mime: 'video/mp4',
  }))
  await executor.run({
    params: sequenceNode.params.parse({
      instanceVersion: 2,
      subtitles: false,
      clips: [
        { clipInstanceId: 'c1', source: 'v1', port: 'video', edgeId: 'e1', in: 0, sound: 'legacy' },
      ],
    }),
    inputs: {
      clips: [
        {
          type: 'video',
          assetId: 'a1',
          mime: 'video/mp4',
          source: 'v1',
          sourcePort: 'video',
          edgeId: 'e1',
        },
      ],
    },
    progress: vi.fn(),
    signal: new AbortController().signal,
    media: {
      probe: async () => ({
        hasVideo: true,
        hasAudio: true,
        duration: 5.088,
        videoDuration: 5.041667,
        width: 496,
        height: 864,
      }),
      compose,
    },
  } as unknown as ExecutorContext)
  expect(compose.mock.calls[0]![0].clips[0]!.out).toBeCloseTo(5.0417, 3)
})

it.each([
  ['voice', 3, 0],
  ['voice', 1, 0],
  ['mix', 3, 0.6],
  ['mix', 1, 0.6],
] as const)('切分 %s 实例后可导出，%s 秒配音只播放一次', async (sound, duration, gain) => {
  const doc = createDoc()
  const id = createElement(doc, {
    kind: 'node',
    nodeType: 'plein/sequence',
    nodeVersion: 2,
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    params: {
      instanceVersion: 2,
      subtitles: false,
      clips: [
        {
          clipInstanceId: 'c1',
          source: 'v1',
          port: 'video',
          edgeId: 'e1',
          in: 0,
          sound,
          volume: 0.6,
          dialogue: 'line',
        },
      ],
    },
  })
  expect(splitSequenceInstance(doc, id, 'c1', 2)).toBeTruthy()
  const params = sequenceNode.params.parse(doc.get(id)!.params)
  doc.destroy()
  const compose = vi.fn(async (_spec: ComposeSpec) => ({ assetId: 'film', mime: 'video/mp4' }))
  await executor.run({
    params,
    inputs: {
      clips: [
        {
          type: 'video',
          kind: 'video',
          assetId: 'a1',
          source: 'v1',
          sourcePort: 'video',
          edgeId: 'e1',
        },
      ],
      dialogue: [{ type: 'audio', kind: 'audio', assetId: 'voice', source: 'line' }],
    },
    progress: vi.fn(),
    signal: new AbortController().signal,
    media: {
      probe: async ({ assetId }: { assetId: string }) =>
        assetId === 'a1'
          ? { hasVideo: true, hasAudio: true, duration: 4, videoDuration: 4 }
          : { hasVideo: false, hasAudio: true, duration },
      compose,
    },
  } as unknown as ExecutorContext)
  const spec = compose.mock.calls[0]![0]
  expect(spec.clips.map((c) => [c.in, c.out, c.volume])).toEqual([
    [0, 2, gain],
    [2, 4, gain],
  ])
  expect(spec.audio).toMatchObject([{ asset: { assetId: 'voice' }, start: 0, duration }])
})
