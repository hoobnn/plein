import { type SyncStatus, useCanvas } from '../stores/canvas'
import { reviewRestoredDraft } from '../canvas/restoredDraft'
import { Button } from '../ui/Button'

const SYNC_LABELS: Record<SyncStatus, string> = {
  local: '本地演示',
  connecting: '连接中…',
  cached: '本机缓存 · 连接中…',
  syncing: '同步中…',
  connected: '已同步',
  disconnected: '离线 · 改动先存在本机',
  restored: '已恢复备份 · 查看旧稿',
}
/** 悬停时的完整说明 */
const SYNC_HINTS: Record<SyncStatus, string> = {
  local: '本地演示，不保存',
  connecting: '正在连接本机服务',
  cached: '先显示上次打开时存在本机的画布，连上服务后补齐差异',
  syncing: '已连上服务，正在交换差异',
  connected: '已同步，改动实时保存到本机服务',
  restored: '本页的改动不会自动同步，可以下载旧稿或打开恢复后的画布',
  disconnected: '离线：改动先存在浏览器里，恢复连接后自动同步；没加载过的素材暂时显示不了',
}
/** 没有本机缓存（隐私模式等）时断线：改动只在这个页面里 */
const VOLATILE = {
  label: '离线 · 改动未保存',
  hint: '离线：浏览器存不了缓存，改动只在这个页面里，关闭或刷新会丢失；恢复连接后自动同步',
}

/** 同步状态：正常同步时只留一个点，异常才写出来 */
export function SyncDot({ sync, showLabel = false }: { sync: SyncStatus; showLabel?: boolean }) {
  const localCache = useCanvas((s) => s.localCache)
  const cacheSaved = useCanvas((s) => s.cacheSaved)
  if (sync === 'restored') {
    return (
      <Button
        className="text-warning"
        size="sm"
        data-testid={showLabel ? undefined : 'sync-status'}
        data-sync={sync}
        title={SYNC_HINTS.restored}
        onClick={() => {
          const { canvasId, engine } = useCanvas.getState()
          if (canvasId) void reviewRestoredDraft(canvasId, engine?.doc.ydoc)
        }}
      >
        {SYNC_LABELS.restored}
      </Button>
    )
  }
  const volatile = sync === 'disconnected' && !localCache
  const pending = sync === 'disconnected' && localCache && !cacheSaved
  const label = volatile ? VOLATILE.label : pending ? '离线 · 正在保存到本机' : SYNC_LABELS[sync]
  const hint = volatile
    ? VOLATILE.hint
    : pending
      ? '离线改动正在写入浏览器缓存，请等待保存完成后再刷新或关闭'
      : SYNC_HINTS[sync]
  return (
    <span
      className={`flex min-w-0 items-center gap-tight px-2 text-xs ${sync === 'disconnected' ? 'text-warning' : 'text-ink-subtle'}`}
      title={hint}
      data-testid={showLabel ? undefined : 'sync-status'}
      data-sync={sync}
      data-cache={!localCache ? 'unavailable' : cacheSaved ? 'saved' : 'saving'}
    >
      <span
        className={`size-1.5 flex-none rounded-full ${sync === 'connected' ? 'bg-success' : sync === 'disconnected' ? 'bg-warning' : 'bg-ink-subtle'}`}
        aria-hidden="true"
      />
      <span
        className={
          !showLabel && (sync === 'connected' || sync === 'local') ? 'sr-only' : 'truncate'
        }
      >
        {label}
      </span>
    </span>
  )
}
