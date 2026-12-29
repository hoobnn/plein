import { describe, expect, it, vi } from 'vite-plus/test'
import * as Y from 'yjs'
import { CACHE_OWNER_KEY, localCacheName, markCacheOwner } from '../../canvas/localCache'
import { exportDraft, reviewRestoredDraft } from '../../canvas/restoredDraft'
import { useCanvas } from '../../stores/canvas'
import { choiceDialog } from '../../ui/Dialog'
import { downloadBlob } from '../../ui/download'
import { listDrafts, previousDrafts, readDraft } from './draftCache'

vi.mock('../../ui/download', () => ({ downloadBlob: vi.fn() }))
vi.mock('../../ui/Dialog', () => ({ choiceDialog: vi.fn() }))

// 这里只模拟 IndexedDB 的异步打开和标记查询。逐条读取 Yjs 更新由真实浏览器回归。
function stubCaches(entries: Map<string, unknown>) {
  const close = vi.fn()
  const read = vi.fn()
  const success = (result: unknown) => {
    const request = { result, onsuccess: null as (() => void) | null }
    queueMicrotask(() => request.onsuccess?.())
    return request
  }
  const open = vi.fn((name: string) =>
    success({
      close,
      transaction: (store: string, mode: string) => {
        if (store !== 'custom' || mode !== 'readonly') throw new Error('草稿内容不应被读取')
        return {
          objectStore: () => ({
            get: (key: string) => {
              read(name, key)
              return success(entries.get(name))
            },
          }),
        }
      },
    }),
  )
  vi.stubGlobal('indexedDB', {
    databases: async () => [...entries.keys()].map((name) => ({ name })),
    open,
  })
  return { close, open, read }
}

describe('整库恢复前的旧稿', () => {
  it('只枚举本画布的旧代号和旧版缓存，浏览器不支持时静默跳过', async () => {
    const first = crypto.randomUUID()
    const now = crypto.randomUUID()
    const legacy = localCacheName('cv1')
    const prior = localCacheName('cv1', first)
    const names = [legacy, prior, localCacheName('cv1', now), localCacheName('cv11'), 'unrelated']
    const databases = vi.fn().mockResolvedValue(names.map((name) => ({ name })))
    vi.stubGlobal('indexedDB', { databases })
    try {
      expect(await previousDrafts('cv1', '')).toEqual([])
      expect(databases).not.toHaveBeenCalled()
      expect(await previousDrafts('cv1', now)).toEqual([legacy, prior])
      databases.mockRejectedValueOnce(new Error('denied'))
      expect(await previousDrafts('cv1', now)).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('全库仅显示已标记的同账号旧稿，未标记缓存只能从本画布查看，下载前再次核对', async () => {
    const now = crypto.randomUUID()
    const a = localCacheName('cv_a', crypto.randomUUID())
    const b = localCacheName('cv_b')
    const legacy = localCacheName('cv_a')
    const entries = new Map<string, unknown>([
      [a, JSON.stringify({ owner: 'me', openedAt: 10 })],
      [legacy, undefined],
      [localCacheName('cv_b', now), JSON.stringify({ owner: 'me', openedAt: 50 })],
      [localCacheName('cv_c'), JSON.stringify({ owner: 'other', openedAt: 40 })],
      [localCacheName('cv_d'), '{'],
      [localCacheName('cv_e'), JSON.stringify({ owner: 'me', openedAt: 1e20 })],
      [localCacheName('cv_f', '-'.repeat(36)), undefined],
      [localCacheName('cv/g'), undefined],
    ])
    markCacheOwner(
      {
        set: async (key, value) => {
          if (key === CACHE_OWNER_KEY) entries.set(b, value)
          return key
        },
      },
      'me',
    )
    const { close, open, read } = stubCaches(entries)
    const { signal } = new AbortController()
    try {
      const found = await listDrafts('me', now, undefined, signal)
      expect(found.map((draft) => draft.name)).toEqual([b, a])
      expect(open).toHaveBeenCalledTimes(6)
      expect(read).toHaveBeenCalledWith(b, CACHE_OWNER_KEY)
      const scoped = await listDrafts('me', now, 'cv_a', signal)
      expect(scoped).toEqual([found[1], { name: legacy, canvasId: 'cv_a', legacy: true }])
      entries.set(b, JSON.stringify({ owner: 'other', openedAt: 60 }))
      await expect(readDraft(found[0]!, 'me', signal)).rejects.toThrow('草稿已变化')
      expect(close).toHaveBeenCalledTimes(open.mock.calls.length)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('关闭面板时取消尚在打开的读操作，释放库且不再读取', async () => {
    const name = localCacheName('cv_a')
    const { close, open, read } = stubCaches(new Map([[name, undefined]]))
    const controller = new AbortController()
    try {
      const entry = { name, canvasId: 'cv_a', legacy: true }
      const pending = readDraft(entry, 'me', controller.signal)
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await expect(readDraft(entry, 'me', controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
      })
      expect(open).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledOnce()
      expect(read).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('标记写入失败时仍可按原画布找回旧稿', async () => {
    const name = localCacheName('cv_a')
    stubCaches(new Map([[name, undefined]]))
    const { signal } = new AbortController()
    try {
      markCacheOwner({ set: () => Promise.reject(new Error('storage unavailable')) }, 'me')
      const epoch = crypto.randomUUID()
      expect(await listDrafts('me', epoch, undefined, signal)).toEqual([])
      expect(await listDrafts('me', epoch, 'cv_a', signal)).toEqual([
        { name, canvasId: 'cv_a', legacy: true },
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('导出的 JSON 仅包含该画布的内容，不影响当前文档；切换画布后不执行延迟返回的选择', async () => {
    const doc = new Y.Doc()
    const initial = useCanvas.getState()
    vi.mocked(downloadBlob).mockClear()
    try {
      doc.getMap('meta').set('schemaVersion', 12)
      doc.getMap('elements').set('old', { name: '离线内容' })
      useCanvas.setState({ sync: 'restored', canvasId: 'cv1' })
      vi.mocked(choiceDialog).mockResolvedValue('alternate')
      const pending = reviewRestoredDraft('cv1', doc)
      useCanvas.setState({ sync: 'connected', canvasId: 'cv2' })
      await pending
      expect(downloadBlob).not.toHaveBeenCalled()
      const before = Y.encodeStateAsUpdate(doc)
      exportDraft(doc, 'cv1')
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before)
      const [blob, filename] = vi.mocked(downloadBlob).mock.calls[0]!
      expect(filename).toBe('恢复前的画布-cv1.json')
      expect(JSON.parse(await blob.text())).toEqual({
        canvasId: 'cv1',
        meta: { schemaVersion: 12 },
        elements: { old: { name: '离线内容' } },
        edges: {},
      })
    } finally {
      useCanvas.setState(initial, true)
      doc.destroy()
    }
  })
})
