import { ExternalPlatform, type ExternalAuthAction, type ExternalAuthState } from '@plein/protocol'
import { jimengCanvas } from './jimeng-canvas'
import { jimengCanvasMedia } from './jimeng-canvas-media'
import { jimengNovel } from './jimeng-novel'
import { jimengNovelMedia } from './jimeng-novel-media'
import { klingChannel } from './kling'
import { KlingBrowser } from './kling/browser'
import type { ExternalMediaProvider } from './media-provider'
import type { CanvasProvider } from './provider'

export type ChannelAuth =
  | 'dreamina-canvas'
  | 'jimeng-novel'
  | ((action: ExternalAuthAction) => Promise<ExternalAuthState>)

interface ChannelAdapter {
  canvas: CanvasProvider
  media: ExternalMediaProvider
  auth: ChannelAuth
  draft?: 'canvas' | 'novel'
}
export type Channels = Record<ExternalPlatform, ChannelAdapter>

/** A project binding never falls back to another channel or to another service's browser session. */
export function externalChannels(dataDir: string, maxSize: number) {
  const kling = new KlingBrowser(dataDir)
  const channels: Channels = {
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
    },
    'kling-canvas': klingChannel(kling, maxSize),
  }
  function adapters<K extends keyof ChannelAdapter>(key: K) {
    return Object.fromEntries(
      ExternalPlatform.options.map((id) => [id, channels[id][key]]),
    ) as Record<ExternalPlatform, ChannelAdapter[K]>
  }
  return {
    channels,
    canvas: adapters('canvas'),
    media: adapters('media'),
    auth: adapters('auth'),
    close: () => kling.close(),
  }
}
