import { ExternalPlatform } from '@plein/protocol'
import { jimengCanvas } from './jimeng-canvas'
import { jimengCanvasMedia } from './jimeng-canvas-media'
import { jimengNovel } from './jimeng-novel'
import { jimengNovelMedia } from './jimeng-novel-media'
import type { ExternalMediaProvider } from './media-provider'
import type { CanvasProvider } from './provider'

/** 渠道 ID 是持久化契约。新增渠道须显式选择适配器，不能回退到另一渠道的 CLI。 */
interface ChannelAdapter {
  canvas: CanvasProvider
  media: ExternalMediaProvider
  uploadLimit?: number
  auth: 'dreamina-canvas' | 'jimeng-novel'
  draft?: 'canvas' | 'novel'
}

export const channels: Record<ExternalPlatform, ChannelAdapter> = {
  'jimeng-canvas': {
    canvas: jimengCanvas,
    media: jimengCanvasMedia,
    auth: 'dreamina-canvas',
    draft: 'canvas',
  },
  'jimeng-novel': {
    canvas: jimengNovel,
    media: jimengNovelMedia,
    auth: 'jimeng-novel',
    draft: 'novel',
    uploadLimit: 128 * 1024 * 1024,
  },
}

function adapters<K extends 'canvas' | 'media'>(key: K) {
  return Object.fromEntries(
    ExternalPlatform.options.map((id) => [id, channels[id][key]]),
  ) as Record<ExternalPlatform, ChannelAdapter[K]>
}

export const canvasProviders = adapters('canvas')
export const mediaProviders = adapters('media')
export function uploadLimit(id: ExternalPlatform, max: number) {
  return Math.min(max, channels[id].uploadLimit ?? max)
}
