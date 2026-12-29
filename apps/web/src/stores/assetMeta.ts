import type { Asset } from '@plein/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'

export const ASSET_META_CACHE_LIMIT = 512
export const ASSET_META_CONCURRENCY = 6

interface Read {
  id: string
  promise: Promise<Asset>
  resolve(asset: Asset): void
  reject(error: unknown): void
  readers: number
  controller?: AbortController
}

/** 请求中去重；不可变元信息按最近使用淘汰，活跃组件自持结果。 */
export class AssetMetaCache {
  private pending = new Map<string, Read>()
  private queued = new Set<Read>()
  private active = 0
  private loaded = new Map<string, Asset>()

  constructor(private readonly limit = ASSET_META_CACHE_LIMIT) {}

  get stats() {
    return { ready: this.loaded.size, pending: this.pending.size, limit: this.limit }
  }

  get(id: string) {
    const asset = this.loaded.get(id)
    if (asset) {
      this.loaded.delete(id)
      this.loaded.set(id, asset)
    }
    return asset
  }

  load(id: string): Promise<Asset> {
    // 命令式调用要等结果，即使同 ID 的 UI 已卸载也继续读取。
    return this.subscribe(id).promise
  }

  /** 列表和单项共用同一队列。最后一个订阅者离开时才撤销。 */
  subscribe(id: string) {
    const asset = this.get(id)
    if (asset) return { promise: Promise.resolve(asset), release() {} }
    let request = this.pending.get(id)
    if (!request) {
      let resolve!: Read['resolve']
      let reject!: Read['reject']
      const promise = new Promise<Asset>((done, fail) => {
        resolve = done
        reject = fail
      })
      request = { id, promise, resolve, reject, readers: 0 }
      this.pending.set(id, request)
      this.queued.add(request)
      this.pump()
    }
    const read = request
    read.readers++
    let released = false
    return {
      promise: read.promise,
      release: () => {
        if (released) return
        released = true
        if (--read.readers || this.pending.get(id) !== read) return
        // StrictMode 重挂载、更新列表时，仍在使用的 ID 可在同一轮重新订阅。
        queueMicrotask(() => {
          if (read.readers || this.pending.get(id) !== read) return
          this.pending.delete(id)
          this.queued.delete(read)
          read.controller?.abort()
          read.reject(new DOMException('已取消素材读取', 'AbortError'))
        })
      },
    }
  }

  private pump() {
    while (this.active < ASSET_META_CONCURRENCY && this.queued.size) {
      const read = this.queued.values().next().value!
      this.queued.delete(read)
      void this.fetch(read)
    }
  }

  private async fetch(read: Read) {
    this.active++
    read.controller = new AbortController()
    try {
      const asset = await api.assetMeta(read.id, read.controller.signal)
      if (this.pending.get(read.id) !== read) return
      this.loaded.set(read.id, asset)
      while (this.loaded.size > this.limit) this.loaded.delete(this.loaded.keys().next().value!)
      read.resolve(asset)
    } catch (error) {
      read.reject(error)
    } finally {
      if (this.pending.get(read.id) === read) this.pending.delete(read.id)
      this.active--
      this.pump()
    }
  }
}

export const assetMetaCache = new AssetMetaCache()
export const loadAssetMeta = (id: string): Promise<Asset> => assetMetaCache.load(id)

/** 最近缓存的元信息；未加载、读取失败或已淘汰时为 undefined */
export const assetMetaNow = (id: string): Asset | undefined => assetMetaCache.get(id)

/** 列表里展示尺寸、时长用；读不到时为 null */
export function useAssetMeta(id: string | undefined): Asset | null {
  const [meta, setMeta] = useState<Asset | null>(() => (id && assetMetaNow(id)) || null)
  useEffect(() => {
    setMeta((id && assetMetaNow(id)) || null)
    if (!id) return
    let live = true
    const read = assetMetaCache.subscribe(id)
    read.promise.then(
      (m) => live && setMeta(m),
      () => {},
    )
    return () => {
      live = false
      read.release()
    }
  }, [id])
  return meta
}

/** 一组资产的元信息；reload 只重试尚未成功读取的项，保留不可变资产缓存。 */
export function useAssetMetas(ids: string[], reload = 0) {
  const key = JSON.stringify([...new Set(ids.filter(Boolean))])
  const requested = useMemo(() => new Set<string>(JSON.parse(key) as string[]), [key])
  const retained = useRef({ key: '', assets: new Map<string, Asset>() })
  const [state, setState] = useState<{
    key: string
    revision: number
    errors: Record<string, string>
  }>({
    key: '',
    revision: 0,
    errors: {},
  })
  useEffect(() => {
    const current = JSON.parse(key) as string[]
    let live = true
    const assets = new Map<string, Asset>()
    for (const id of current) {
      const asset = retained.current.assets.get(id) ?? assetMetaNow(id)
      if (asset) assets.set(id, asset)
    }
    retained.current = { key, assets }
    const releases: Array<() => void> = []
    // revision 单调递增：已知素材集合一变就 +1，调用方据此判断时长等信息是否更新。
    setState((s) => ({ key, revision: s.revision + 1, errors: {} }))
    for (const id of current) {
      if (assets.has(id)) continue
      const read = assetMetaCache.subscribe(id)
      releases.push(read.release)
      read.promise.then(
        (asset) => {
          if (live) {
            assets.set(id, asset)
            setState((s) => ({ ...s, revision: s.revision + 1 }))
          }
        },
        (error: unknown) => {
          if (live)
            setState((s) => ({
              ...s,
              key,
              errors: {
                ...s.errors,
                [id]: error instanceof Error ? error.message : '素材信息读取失败',
              },
            }))
        },
      )
    }
    return () => {
      live = false
      for (const release of releases) release()
    }
  }, [key, reload])
  // 首个 effect 跑完之前还没有这一份快照，用一个稳定的空表占位。
  const fallback = useMemo(() => new Map<string, Asset>(), [])
  const assets = state.key === key ? retained.current.assets : fallback
  const get = useCallback(
    (id: string | undefined) => {
      if (!id || !requested.has(id)) return undefined
      // 异步操作可能持有重试前的 getter；同一列表读最新快照，外部成功重试也补入本地保留。
      const current = retained.current.key === key ? retained.current.assets : assets
      const asset = current.get(id) ?? assetMetaNow(id)
      if (asset) current.set(id, asset)
      return asset
    },
    [requested, key, assets],
  )
  const errors = useMemo(
    () =>
      Object.entries(state.key === key ? state.errors : {})
        .filter(([id]) => !get(id))
        .map(([id, message]) => ({ id, message })),
    [state.key, state.errors, key, get],
  )
  const loading = ids.some((id) => id && !get(id) && !errors.some((error) => error.id === id))
  return useMemo(
    () => ({ get, errors, loading, revision: state.revision }),
    [get, errors, loading, state.revision],
  )
}
