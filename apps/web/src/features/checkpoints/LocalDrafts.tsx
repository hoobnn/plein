import { useEffect, useRef, useState } from 'react'
import { exportDraft } from '../../canvas/restoredDraft'
import { useSession } from '../../stores/session'
import { Button } from '../../ui/Button'
import { stampTime } from '../../ui/format'
import { type CachedDraft, listDrafts, readDraft } from './draftCache'
import { useCheckpoints } from './store'

/** 画布检查点只列当前画布。设置页也能找回恢复后已不存在的画布。 */
export function LocalDrafts({ canvasId }: { canvasId?: string }) {
  const owner = useSession((s) => s.info?.principal?.id)
  const epoch = useSession((s) => s.info?.syncEpoch)
  if (!epoch || !owner) return null
  return (
    <DraftList
      key={JSON.stringify([owner, epoch, canvasId])}
      owner={owner}
      epoch={epoch}
      canvasId={canvasId}
    />
  )
}

function DraftList({
  owner,
  epoch,
  canvasId,
}: {
  owner: string
  epoch: string
  canvasId?: string
}) {
  const [open, setOpen] = useState(!!canvasId)
  const [entries, setEntries] = useState<CachedDraft[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const task = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    task.current = controller
    void listDrafts(owner, epoch, canvasId, controller.signal).then((found) => {
      if (!controller.signal.aborted) setEntries(found)
    })
    return () => controller.abort()
  }, [owner, canvasId, epoch, open])
  if (!open)
    return (
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        查找恢复前的本机草稿
      </Button>
    )
  if (canvasId && !entries?.length) return null
  const download = async (entry: CachedDraft) => {
    const signal = task.current?.signal
    if (!signal || signal.aborted) return
    const panel = useCheckpoints.getState().open
    const current = () => {
      const session = useSession.getState()
      return (
        !signal.aborted &&
        session.status === 'ready' &&
        session.info?.principal?.id === owner &&
        session.info.syncEpoch === epoch &&
        (!canvasId || useCheckpoints.getState().open === panel)
      )
    }
    setError(false)
    setBusy(true)
    try {
      const doc = await readDraft(entry, owner, signal)
      try {
        if (current()) exportDraft(doc, entry.canvasId)
      } finally {
        doc.destroy()
      }
    } catch {
      if (current()) setError(true)
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }
  return (
    <section
      className="flex max-h-52 flex-col gap-2 overflow-y-auto border-b border-line px-5 py-3 text-sm"
      aria-label="恢复前的本机草稿"
    >
      <p>恢复前的本机草稿 · 下载 JSON 核对文字和素材引用，不影响当前画布</p>
      {!entries ? (
        <p>正在查找本机草稿…</p>
      ) : !entries.length ? (
        <p>未找到本账号可读取的旧稿。旧版未标记账号的缓存可在对应画布的检查点中查看。</p>
      ) : null}
      {entries?.map((entry, i) => (
        <div key={entry.name} className="flex flex-wrap items-center gap-2">
          {!canvasId && <code>{entry.canvasId}</code>}
          {entry.openedAt && (
            <span className="text-xs text-ink-muted">曾打开于 {stampTime(entry.openedAt)}</span>
          )}
          <Button
            disabled={busy}
            size="sm"
            variant="secondary"
            onClick={() => void download(entry)}
          >
            下载旧稿{entries.length > 1 ? ' ' + (i + 1) : ''}
          </Button>
        </div>
      ))}
      {error && (
        <p role="alert" className="text-danger">
          读取恢复前的本机草稿失败，请确认浏览器缓存仍可用。
        </p>
      )}
    </section>
  )
}
