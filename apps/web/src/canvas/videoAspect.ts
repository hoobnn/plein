import type { Engine } from '@plein/canvas-core'
import { fitAspect, videoAssetOf } from '@plein/doc'
import { assetMetaCache } from '../stores/assetMeta'

/** 视频的宽高比；读不到尺寸时为 null */
export type RatioOf = (assetId: string, signal: AbortSignal) => Promise<number | null>

/** 入库尺寸已按旋转元数据换算。只释放当前画布的订阅，其他读者仍能共享请求。 */
async function videoRatio(assetId: string, signal: AbortSignal) {
  const read = assetMetaCache.subscribe(assetId)
  signal.addEventListener('abort', read.release, { once: true })
  try {
    const { width, height } = await read.promise
    return width && height ? width / height : null
  } finally {
    signal.removeEventListener('abort', read.release)
    read.release()
  }
}

interface VideoSize {
  nodes: Set<string>
  ratio?: number | null
  pending?: AbortController
  retryOnFailure: boolean
}

/**
 * 结果是视频的节点，卡片形状始终跟视频本身的宽高比一致：
 * 新结果到达、切换候选时在这里调整（长边和中心不动）。
 * 视频素材元素由引擎按封面比例自适应（Engine.fitMedia），这里不重复处理，免得两边取整不同来回改。
 * 每个客户端算出的结果相同，并发写入也不会来回抖。
 */
export function watchVideoAspect(engine: Engine, ratioOf: RatioOf = videoRatio) {
  const { doc } = engine
  const cache = new Map<string, VideoSize>()
  const sources = new Map<string, string>()

  const fit = (id: string, assetId: string, entry: VideoSize) => {
    if (entry.ratio && videoAssetOf(doc.get(id)) === assetId) fitAspect(doc, id, entry.ratio)
  }
  const load = async (assetId: string, entry: VideoSize) => {
    entry.pending = new AbortController()
    entry.retryOnFailure = false
    try {
      entry.ratio = await ratioOf(assetId, entry.pending.signal)
    } catch {
      // 重连可能先于离线请求的失败回调，只在这时补发一次。
      entry.pending = undefined
      if (cache.get(assetId) === entry && entry.retryOnFailure) void load(assetId, entry)
      return
    }
    entry.pending = undefined
    if (cache.get(assetId) !== entry) return
    for (const id of entry.nodes) fit(id, assetId, entry)
  }

  const check = (id: string) => {
    const el = doc.get(id)
    const assetId = el?.kind === 'node' ? videoAssetOf(el) : undefined
    const previous = sources.get(id)
    if (previous !== assetId) {
      if (previous) {
        const entry = cache.get(previous)!
        entry.nodes.delete(id)
        if (!entry.nodes.size) {
          cache.delete(previous)
          entry.pending?.abort()
        }
        sources.delete(id)
      }
      if (assetId) {
        let entry = cache.get(assetId)
        if (!entry) {
          entry = { nodes: new Set(), retryOnFailure: false }
          cache.set(assetId, entry)
          void load(assetId, entry)
        }
        entry.nodes.add(id)
        sources.set(id, assetId)
      }
    }
    if (assetId) fit(id, assetId, cache.get(assetId)!)
  }

  for (const el of doc.elements()) check(el.id)
  const off = doc.subscribe((change) => {
    for (const id of change.elements) check(id)
  })
  return {
    retryFailed() {
      for (const [assetId, entry] of cache) {
        if (entry.pending) entry.retryOnFailure = true
        else if (entry.ratio === undefined) void load(assetId, entry)
      }
    },
    dispose() {
      off()
      sources.clear()
      for (const entry of cache.values()) entry.pending?.abort()
      cache.clear()
    },
  }
}
