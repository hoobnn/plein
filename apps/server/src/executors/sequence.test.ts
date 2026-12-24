import { sequenceNode } from '@plein/nodes'
import type { ExecutorContext } from '@plein/plugin-sdk'
import { expect, it, vi } from 'vite-plus/test'
import { coreServerPlugin } from './core'

const executor = coreServerPlugin.executors.find((e) => e.node.type === 'plein/sequence')!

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
