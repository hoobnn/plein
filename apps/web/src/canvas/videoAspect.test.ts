import type { Engine } from '@plein/canvas-core'
import { createDoc, createElement, deleteElements, type NodeResult, setResults } from '@plein/doc'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { api } from '../api/client'
import { ASSET_META_CONCURRENCY, assetMetaCache } from '../stores/assetMeta'
import { watchVideoAspect } from './videoAspect'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  vi.restoreAllMocks()
})

const result = (assetId: string): NodeResult => ({
  id: assetId,
  port: 'video',
  value: { type: 'video', assetId },
  runId: assetId,
  at: 1,
})
function setup() {
  const doc = createDoc(undefined, { schedule: () => {} })
  const add = (assetId: string) => {
    const id = createElement(doc, {
      kind: 'node',
      x: 0,
      y: 0,
      w: 200,
      h: 200,
      results: [result(assetId)],
    })
    doc.flush()
    return id
  }
  const change = (id: string, assetId: string) => {
    doc.ydoc.transact(() => setResults(doc, id, [result(assetId)]))
    doc.flush()
  }
  const ratioOf = vi.fn(async () => 2)
  const { dispose: off, retryFailed } = watchVideoAspect({ doc } as Engine, ratioOf)
  cleanups.push(() => {
    off()
    doc.destroy()
    doc.ydoc.destroy()
  })
  return { doc, add, change, ratioOf, off, retryFailed }
}

function pendingMetadata() {
  const signals = new Map<string, AbortSignal>()
  const load = vi.spyOn(api, 'assetMeta').mockImplementation((id, signal) => {
    signals.set(id, signal!)
    return new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    })
  })
  const doc = createDoc(undefined, { schedule: () => {} })
  const add = (asset: string) =>
    createElement(doc, {
      kind: 'node',
      x: 0,
      y: 0,
      w: 200,
      h: 200,
      results: [result(asset)],
    })
  const watcher = watchVideoAspect({ doc } as Engine)
  cleanups.push(() => {
    watcher.dispose()
    doc.destroy()
    doc.ydoc.destroy()
  })
  return { signals, load, doc, add, watcher }
}

describe('视频比例缓存生命周期', () => {
  it('切换画布时取消旧队列和独占请求，保留共享读取并立即处理新画布', async () => {
    const { signals, load, doc, add, watcher } = pendingMetadata()
    for (let i = 0; i < ASSET_META_CONCURRENCY * 4; i++) add('old-' + i)
    doc.flush()
    const shared = assetMetaCache.subscribe('old-0')
    const next = assetMetaCache.subscribe('new-canvas')
    const stopped = Promise.allSettled([shared.promise, next.promise])
    try {
      expect(load).toHaveBeenCalledTimes(ASSET_META_CONCURRENCY)
      watcher.dispose()
      await vi.waitFor(() => expect(signals.has('new-canvas')).toBe(true))
      expect(load).toHaveBeenCalledTimes(ASSET_META_CONCURRENCY + 1)
      expect(assetMetaCache.stats.pending).toBe(2)
      for (const [id, signal] of signals) {
        expect(signal.aborted).toBe(id !== 'old-0' && id !== 'new-canvas')
      }
    } finally {
      watcher.dispose()
      shared.release()
      next.release()
      await stopped
    }
  })

  it('更换结果或删除节点只在最后一个引用消失时取消待查尺寸', async () => {
    const { signals, doc, add } = pendingMetadata()
    const a = add('same-video')
    const b = add('same-video')
    doc.flush()
    setResults(doc, a, [result('replacement')])
    doc.flush()
    await Promise.resolve()
    expect(signals.get('same-video')?.aborted).toBe(false)
    deleteElements(doc, [b])
    doc.flush()
    await Promise.resolve()
    expect(signals.get('same-video')?.aborted).toBe(true)
    expect(signals.get('replacement')?.aborted).toBe(false)
    deleteElements(doc, [a])
    doc.flush()
    await Promise.resolve()
    expect(signals.get('replacement')?.aborted).toBe(true)
    expect(assetMetaCache.stats.pending).toBe(0)
  })

  it.each([false, true])(
    '同一失败素材重连后只重试一次，校正所有引用（重连时请求在途 %s）',
    async (pending) => {
      const { doc, add, ratioOf, retryFailed } = setup()
      ratioOf.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(9 / 16)
      const first = add('offline')
      const second = add('offline')
      if (!pending) await Promise.resolve()
      retryFailed()
      await Promise.resolve()
      await Promise.resolve()
      doc.flush()
      retryFailed()
      expect(ratioOf).toHaveBeenCalledTimes(2)
      for (const id of [first, second]) expect(doc.get(id)).toMatchObject({ w: 113, h: 200 })
    },
  )

  it('重连只读失败资产，切换结果或解绑后忽略原重试响应', async () => {
    const { doc, add, ratioOf, retryFailed, change, off } = setup()
    let resolve!: (ratio: number) => void
    ratioOf.mockRejectedValueOnce(new Error('offline'))
    const first = add('offline')
    const second = add('offline')
    add('ready')
    await Promise.resolve()
    ratioOf.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    retryFailed()
    change(first, 'ready')
    expect(ratioOf).toHaveBeenCalledTimes(3)
    off()
    resolve(0.5)
    await Promise.resolve()
    expect(doc.get(first)).toMatchObject({ w: 200, h: 100 })
    expect(doc.get(second)).toMatchObject({ w: 200, h: 200 })
  })

  it('连续换结果后历史比例可回收，重访重新读取而当前结果仍复用', async () => {
    const { doc, add, change, ratioOf } = setup()
    const id = add('video-0')
    for (let i = 1; i < 100; i++) change(id, `video-${i}`)
    await Promise.resolve()
    doc.flush()
    expect(ratioOf).toHaveBeenCalledTimes(100)
    // 重访每一项：只有最后一项仍活跃，其余都必须重新取尺寸。
    for (let i = 99; i >= 0; i--) {
      const other = add(`video-${i}`)
      deleteElements(doc, [other])
      doc.flush()
    }
    expect(ratioOf).toHaveBeenCalledTimes(199)
  })

  it('共享视频的多个节点只读一次，最后一个引用删除后才释放', async () => {
    const { doc, add, change, ratioOf } = setup()
    const first = add('shared')
    const second = add('shared')
    expect(ratioOf).toHaveBeenCalledTimes(1)
    change(first, 'next')
    const third = add('shared')
    expect(ratioOf).toHaveBeenCalledTimes(2)
    deleteElements(doc, [second, third])
    doc.flush()
    add('shared')
    expect(ratioOf).toHaveBeenCalledTimes(3)
    await Promise.resolve()
    await Promise.resolve()
    expect(doc.get(first)!.w / doc.get(first)!.h).toBe(2)
  })

  it('结果切换后拒绝旧异步尺寸，解绑注销订阅且不写入在途响应', async () => {
    const { doc, add, change, ratioOf, off } = setup()
    let complete!: (ratio: number) => void
    ratioOf.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve
      }),
    )
    const id = add('slow')
    change(id, 'current')
    await Promise.resolve()
    await Promise.resolve()
    expect(doc.get(id)!.w / doc.get(id)!.h).toBe(2)
    complete(0.5)
    await Promise.resolve()
    await Promise.resolve()
    expect(doc.get(id)!.w / doc.get(id)!.h).toBe(2)

    ratioOf.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve
      }),
    )
    change(id, 'pending')
    off()
    complete(0.5)
    await Promise.resolve()
    await Promise.resolve()
    expect(doc.get(id)!.w / doc.get(id)!.h).toBe(2)
    add('after-stop')
    expect(ratioOf).toHaveBeenCalledTimes(3)
  })
})
