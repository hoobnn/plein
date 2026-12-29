import type { Engine } from '@plein/canvas-core'
import type { StaleNodes } from '@plein/protocol'
import { create } from 'zustand'
import { api } from '../../api/client'
import { ApiError } from '../../api/http'
import { isSyncPending, syncPendingRetryDelay } from '../../api/syncPending'
import { useCanvas } from '../../stores/canvas'

/** kept：过期但用户确认过保留（缓存判断不变，整组运行仍会重跑） */
export type StaleKind = 'self' | 'upstream' | 'kept'

/** 工作流与故事板共享的过期提示。 */
export const STALE_TEXT: Record<StaleKind, string> = {
  self: '需重新生成',
  upstream: '上游已改',
  kept: '已保留',
}
export const STALE_HINT: Record<StaleKind, string> = {
  self: '参数或输入改过，当前结果不是按现在的设置生成的',
  upstream: '上游节点改过，重新生成上游后，这里也需要重新生成',
  kept: '结果已过期，你在「查看影响」里确认过先保留',
}

type Watch = { engine: Engine; canvasId: string; refresh(): void }
let activeWatch: Watch | undefined

/** 保留决定不修改文档，成功后显式刷新；旧面板不能刷新其他画布。 */
export function refreshStale(engine: Engine, canvasId: string) {
  if (activeWatch?.engine === engine && activeWatch.canvasId === canvasId) activeWatch.refresh()
}

interface StaleStore {
  /** 节点 id → 自己过期 / 上游过期 / 已确认保留 */
  nodes: ReadonlyMap<string, StaleKind>
  set(s: StaleNodes | null): void
}

export const useStale = create<StaleStore>((set) => ({
  nodes: new Map(),
  set: (s) =>
    set({
      nodes: new Map<string, StaleKind>([
        ...(s?.stale ?? []).map((id) => [id, 'self'] as const),
        ...(s?.upstream ?? []).map((id) => [id, 'upstream'] as const),
        ...(s?.kept ?? []).map((id) => [id, 'kept'] as const),
      ]),
    }),
}))

/**
 * 文档变化后（停一会儿再）问服务端哪些节点需要重跑：
 * 判断要算缓存键，和整组运行用的是同一套规则，所以放在服务端。
 */
export function watchStale(engine: Engine, canvasId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined
  let seq = 0
  let retries = 0
  const online = () => {
    const sync = useCanvas.getState().sync
    return sync === 'connected' || sync === 'local'
  }
  const cancel = () => {
    seq++
    retries = 0
    clearTimeout(timer)
    request?.abort()
    request = undefined
  }
  const load = async () => {
    if (activeWatch !== watcher || !online()) return
    const mine = ++seq
    request = new AbortController()
    try {
      const stale = await api.canvasStale(canvasId, request.signal)
      if (mine === seq && activeWatch === watcher) useStale.getState().set(stale)
    } catch (error) {
      if (mine !== seq || activeWatch !== watcher || !online()) return
      // 同步刚恢复时服务端仍可能没追平；临时 HTTP 故障同样保留旧标记并退避重查。
      const pending = isSyncPending(error)
      if (!pending && error instanceof ApiError && error.status < 500 && error.status !== 429)
        return
      const delay = pending ? syncPendingRetryDelay(retries) : Math.min(1000 * 2 ** retries, 30000)
      retries++
      timer = setTimeout(load, delay)
    } finally {
      if (mine === seq) request = undefined
    }
  }
  const schedule = () => {
    // 改动发生时旧查询就已失效，不等防抖结束才拒绝它。
    cancel()
    if (online()) timer = setTimeout(load, 1200)
  }
  const watcher: Watch = {
    engine,
    canvasId,
    refresh() {
      cancel()
      void load()
    },
  }
  activeWatch = watcher
  useStale.getState().set(null)
  const off = engine.doc.subscribe(schedule)
  // 断线期间的本机修改同步到服务端后，浏览器可能没有任何新的文档增量。
  const offSync = useCanvas.subscribe((state, previous) => {
    if (state.sync !== previous.sync && activeWatch === watcher) watcher.refresh()
  })
  void load()
  return () => {
    off()
    offSync()
    cancel()
    if (activeWatch === watcher) {
      activeWatch = undefined
      useStale.getState().set(null)
    }
  }
}
