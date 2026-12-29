import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderContext } from '@plein/plugin-sdk'
import { ffmpegBin } from '../assets/media'
import { runCli } from '../external-canvas/cli'
import { jimengCanvasCliProvider, jimengNovelCliProvider } from './external-canvas-provider'

vi.mock('../external-canvas/cli', () => ({ runCli: vi.fn() }))

function context(): ProviderContext<Record<string, never>> {
  return {
    settings: {},
    secret: () => undefined,
    fetch,
    signal: new AbortController().signal,
    log: vi.fn(),
    files: { read: vi.fn() },
  } as unknown as ProviderContext<Record<string, never>>
}

describe('外部画布模型目录', () => {
  beforeEach(() => vi.clearAllMocks())

  it('读取短剧模型并过滤脚本模型', async () => {
    vi.mocked(runCli).mockResolvedValueOnce(
      JSON.stringify({
        status: 'success',
        data: {
          models: [
            { key: 'seedream_x', modelId: 'seedream_x', name: '图片 X', kind: 'image' },
            { key: 'seedance_x', modelId: 'seedance_x', name: '视频 X', kind: 'video' },
            { key: 'script_x', modelId: 'script_x', name: '脚本 X', kind: 'text' },
          ],
        },
      }),
    )
    await expect(jimengNovelCliProvider.listRemoteModels?.(context())).resolves.toEqual([
      { id: 'seedream_x', name: '图片 X', kind: 'image' },
      { id: 'seedance_x', name: '视频 X', kind: 'video' },
    ])
    expect(runCli).toHaveBeenCalledWith(
      'jimeng-novel',
      ['model', 'list', '-j', '--full'],
      expect.any(AbortSignal),
    )
  })

  it('合并全能画布各媒体类型并去重', async () => {
    vi.mocked(runCli)
      .mockResolvedValueOnce(
        JSON.stringify({ ok: true, data: { items: [{ model: 'shared', displayName: '共享' }] } }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          ok: true,
          data: { items: [{ model: 'video_x', displayName: '视频 X' }] },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          ok: true,
          data: { items: [{ model: 'shared', displayName: '共享音频' }] },
        }),
      )
    await expect(jimengCanvasCliProvider.listRemoteModels?.(context())).resolves.toEqual([
      { id: 'shared', name: '共享', kind: 'image' },
      { id: 'video_x', name: '视频 X', kind: 'video' },
    ])
    expect(vi.mocked(runCli)).toHaveBeenCalledTimes(3)
  })

  it('读取短剧 CLI 生成的嵌套产物目录', async () => {
    vi.mocked(runCli).mockImplementation(async (_binary, args) => {
      if (args[0] === 'credit')
        return JSON.stringify({ status: 'success', data: { total: 1, unknownCount: 0 } })
      const out = args[args.indexOf('--out') + 1]!
      await mkdir(join(out, 'E01'), { recursive: true })
      const video = execFileSync(ffmpegBin(), [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=32x32:r=4:d=1',
        '-c:v',
        'h264',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ])
      await writeFile(join(out, 'E01', 'S01.mp4'), video)
      return JSON.stringify({ status: 'success', data: { nodeId: 'node-1' } })
    })
    await expect(
      jimengNovelCliProvider.submit(
        {
          capability: 'video.generate',
          model: 'novel-video',
          input: {
            prompt: '测试短剧',
            references: [],
            extra: { target: '123', creditCeiling: 10 },
          },
        },
        context(),
      ),
    ).resolves.toMatchObject({
      state: 'succeeded',
      outputs: [{ kind: 'video', mime: 'video/mp4', name: 'E01/S01.mp4' }],
    })
  })

  it('查询网络失败时保留可恢复任务而不伪报远端失败', async () => {
    const remoteId =
      'plein-jimeng-novel:v1:' +
      Buffer.from(
        JSON.stringify({
          target: '123',
          threadId: 'thread-1',
          runId: 'run-1',
          title: '测试',
          text: '测试',
          operation: 'operation-1',
        }),
      ).toString('base64url')
    vi.mocked(runCli).mockRejectedValueOnce(new Error('network down'))
    await expect(jimengNovelCliProvider.poll?.(remoteId, context())).rejects.toThrow('network down')
  })

  it('生成 CLI 在提交后断网时标记状态未知', async () => {
    vi.mocked(runCli)
      .mockResolvedValueOnce(JSON.stringify({ status: 'success', data: { total: 1 } }))
      .mockRejectedValueOnce(new Error('request timeout'))
    await expect(
      jimengNovelCliProvider.submit(
        {
          capability: 'image.generate',
          model: 'novel-image',
          input: {
            prompt: '测试短剧',
            references: [],
            extra: { target: '123', creditCeiling: 10 },
          },
        },
        context(),
      ),
    ).rejects.toMatchObject({ code: 'unknown', outcome: 'unknown' })
  })
})
