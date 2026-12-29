import type { SessionInfo } from '@plein/protocol'
import { useId, useState } from 'react'
import {
  discardDraft,
  downloadPreviousDraft,
  type InterruptedDraft,
  usePreviousDrafts,
} from '../canvas/interruptedDrafts'
import { useSession } from '../stores/session'
import { Button } from '../ui/Button'
import { confirmDialog } from '../ui/Dialog'
import { stampTime } from '../ui/format'

/** 独立于画布和检查点列表，工作区恢复后即使原项目已不存在，也能找回本页的旧稿。 */
export function InterruptedDrafts() {
  const info = useSession((s) => s.info)
  const signingOut = useSession((s) => s.signingOut)
  const drafts = usePreviousDrafts(info?.principal?.id ?? '', info?.syncEpoch ?? '')
  const [expanded, setExpanded] = useState(false)
  const list = useId()
  if (!info?.principal || signingOut || !drafts.length) return null
  return (
    <aside
      aria-label="恢复前的画布旧稿"
      data-plein-active=""
      className="fixed top-16 left-1/2 z-30 max-w-[calc(100vw-1.5rem)] -translate-x-1/2 rounded-xl border border-line bg-surface p-1 shadow-3"
    >
      <Button
        variant="quiet"
        size="sm"
        aria-controls={list}
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span aria-live="polite" className="text-warning">
          {drafts.length} 份旧稿仅保存在此页
        </span>
        {expanded ? '收起' : '查看旧稿'}
      </Button>
      <div
        id={list}
        hidden={!expanded}
        className="ui-scrollbar max-h-[60vh] overflow-y-auto p-2 text-sm"
      >
        <p className="max-w-sm text-ink-muted">
          刷新或关闭页面会丢失这些草稿。下载的 JSON 包含文字和素材引用，不含素材文件。
        </p>
        <ul>
          {drafts.map((draft) => (
            <DraftRow key={draft.revision} draft={draft} session={info} />
          ))}
        </ul>
      </div>
    </aside>
  )
}

function DraftRow({ draft, session }: { draft: InterruptedDraft; session: SessionInfo }) {
  const [downloaded, setDownloaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const current = () => {
    const { info, status, signingOut } = useSession.getState()
    return status === 'ready' && !signingOut && info === session
  }
  const download = () => {
    if (!current()) return
    try {
      downloadPreviousDraft(draft)
      setDownloaded(true)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }
  const discard = async () => {
    const confirmed = await confirmDialog({
      title: '丢弃这份画布旧稿？',
      message: '请先确认下载的文件可以打开。丢弃后无法从此页找回，不影响当前画布。',
      confirmLabel: '丢弃旧稿',
      danger: true,
    })
    if (confirmed && current()) discardDraft(draft)
  }
  return (
    <li className="mt-2 border-t border-line pt-2">
      <p className="break-all">画布 {draft.canvasId}</p>
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-xs text-ink-subtle">{stampTime(draft.savedAt)}</span>
        <Button variant="secondary" size="sm" onClick={download}>
          下载旧稿
        </Button>
        {downloaded && (
          <Button variant="danger" size="sm" onClick={() => void discard()}>
            丢弃旧稿
          </Button>
        )}
      </div>
      {failed && (
        <p role="alert" className="text-danger">
          下载失败，旧稿仍在此页，请重试。
        </p>
      )}
    </li>
  )
}
