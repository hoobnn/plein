import { describe, expect, it, vi } from 'vite-plus/test'
import type { ProviderContext } from '@plein/plugin-sdk'
import { ProviderError } from '@plein/plugin-sdk'
import { jimengCanvasCliProvider, jimengNovelCliProvider } from './external-canvas-provider'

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

describe('外部画布运行平台', () => {
  it('把全能画布和短剧 CLI 暴露为四类普通媒体模型', () => {
    expect(jimengCanvasCliProvider.models.map((model) => model.id)).toEqual([
      'canvas-image',
      'canvas-video',
      'canvas-speech',
      'canvas-music',
    ])
    expect(jimengNovelCliProvider.models.map((model) => model.id)).toEqual([
      'novel-image',
      'novel-video',
      'novel-speech',
      'novel-music',
    ])
    expect(jimengCanvasCliProvider).toMatchObject({
      idempotent: true,
      limits: { concurrency: 1 },
    })
    expect(jimengNovelCliProvider).toMatchObject({ limits: { concurrency: 1 } })
    expect(jimengNovelCliProvider.idempotent).toBeUndefined()
    expect(typeof jimengNovelCliProvider.poll).toBe('function')
  })

  it('没有积分上限时不调用 CLI，也不提交外部任务', async () => {
    const run = () =>
      jimengCanvasCliProvider.submit(
        {
          capability: 'image.generate',
          model: 'canvas-image',
          input: {
            prompt: '测试',
            count: 1,
            references: [],
            extra: {
              target: '00000000-0000-4000-8000-000000000001',
              remoteModel: 'high_aes_general_v50_flash',
            },
          },
        },
        context(),
      )
    await expect(run()).rejects.toMatchObject<Partial<ProviderError>>({ code: 'invalid_input' })
  })
})
