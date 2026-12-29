import * as Y from 'yjs'
import { CACHE_OWNER_KEY, localCacheName } from '../../canvas/localCache'

export interface CachedDraft {
  name: string
  canvasId: string
  openedAt?: number
  legacy: boolean
}

function parseCacheName(name: string) {
  if (!name.startsWith(localCacheName(''))) return
  const [id, epoch, ...rest] = name.slice(localCacheName('').length).split(':')
  if (rest.length || !id || !/^[\w-]+$/.test(id)) return
  if (epoch !== undefined && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(epoch)) return
  return { id, epoch }
}

/** 没有代号的旧工作区正常复用原缓存。恢复后的当前代号永不作为旧稿。 */
export async function previousDrafts(
  canvasId: string | undefined,
  epoch: string,
): Promise<string[]> {
  if (!epoch) return []
  try {
    const dbs = await indexedDB.databases()
    return dbs.flatMap(({ name }) => {
      const key = name && parseCacheName(name)
      if (!key || key.epoch === epoch || (canvasId && key.id !== canvasId)) return []
      return [name!]
    })
  } catch {
    return []
  }
}

/** y-indexeddb 打开文档时会追加更新。这里仅读取现有库，不写入或创建缓存。 */
function openDraft(name: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name)
    req.onerror = () => reject(req.error)
    req.onupgradeneeded = () => req.transaction?.abort()
    req.onsuccess = () => resolve(req.result)
  })
}

async function checkOwner(db: IDBDatabase, owner: string, allowLegacy: boolean) {
  const raw = await new Promise<unknown>((resolve, reject) => {
    const request = db.transaction('custom', 'readonly').objectStore('custom').get(CACHE_OWNER_KEY)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  // 未标注账号的旧缓存只能由仍可打开对应画布的用户核对，不能从全库列表枚举。
  if (raw === undefined && allowLegacy) return { legacy: true }
  if (typeof raw !== 'string') return
  const stamp = JSON.parse(raw) as { owner?: unknown; openedAt?: unknown }
  if (
    stamp?.owner !== owner ||
    typeof stamp.openedAt !== 'number' ||
    !Number.isFinite(new Date(stamp.openedAt).getTime())
  )
    return
  return { legacy: false, openedAt: stamp.openedAt }
}

/** 设置页由用户主动查找，逐个读取所有者标记，直到下载时才加载文档。 */
export async function listDrafts(
  owner: string,
  epoch: string,
  canvasId: string | undefined,
  signal: AbortSignal,
) {
  const drafts: CachedDraft[] = []
  for (const name of await previousDrafts(canvasId, epoch)) {
    if (signal.aborted) break
    try {
      const db = await openDraft(name)
      try {
        if (signal.aborted) break
        const stamp = await checkOwner(db, owner, !!canvasId)
        if (stamp) drafts.push({ name, canvasId: parseCacheName(name)!.id, ...stamp })
      } finally {
        db.close()
      }
    } catch {
      // 独立跳过在枚举后被清理、不完整或已损坏的数据库。
    }
  }
  return drafts.sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0))
}

export async function readDraft(
  entry: CachedDraft,
  owner: string,
  signal: AbortSignal,
): Promise<Y.Doc> {
  signal.throwIfAborted()
  const db = await openDraft(entry.name)
  const doc = new Y.Doc()
  try {
    signal.throwIfAborted()
    if (!(await checkOwner(db, owner, entry.legacy))) throw new Error('本机草稿已变化')
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('updates', 'readonly')
      const request = tx.objectStore('updates').openCursor()
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        try {
          signal.throwIfAborted()
          Y.applyUpdate(doc, cursor.value)
          cursor.continue()
        } catch (err) {
          tx.abort()
          reject(err)
        }
      }
    })
    signal.throwIfAborted()
    if (!doc.getMap('meta').size) throw new Error('没有可导出的本机画布内容')
    return doc
  } catch (err) {
    doc.destroy()
    throw err
  } finally {
    db.close()
  }
}
