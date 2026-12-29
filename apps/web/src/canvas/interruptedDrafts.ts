import * as Y from 'yjs'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { exportDraft } from './restoredDraft'

// 编辑器被页面状态切换打断时，内存可能是改动唯一的副本。
// 这里只跨组件卸载保留，同一个账号、同一代数据和同一张画布才能接回。
export interface InterruptedDraft {
  revision: number
  owner: string
  canvasId: string
  syncEpoch: string
  savedAt: number
  update: Uint8Array
}

let revision = 0
const useDrafts = create<readonly InterruptedDraft[]>(() => [])

function beforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = ''
}

function publish(drafts: InterruptedDraft[]) {
  if (drafts.length) window.addEventListener('beforeunload', beforeUnload)
  else window.removeEventListener('beforeunload', beforeUnload)
  useDrafts.setState(drafts, true)
}

/** 只列出本账号不能自动回放的版本，画布在新工作区已不存在时同样可取回。 */
export function usePreviousDrafts(owner: string, syncEpoch: string) {
  return useDrafts(
    useShallow((drafts) => drafts.filter((d) => d.owner === owner && d.syncEpoch !== syncEpoch)),
  )
}

/** 旧稿单独解码，不向当前画布写入任何内容。 */
export function downloadPreviousDraft(draft: InterruptedDraft) {
  if (!useDrafts.getState().includes(draft)) return
  const doc = new Y.Doc()
  try {
    Y.applyUpdate(doc, draft.update)
    exportDraft(doc, draft.canvasId)
  } finally {
    doc.destroy()
  }
}

/** 等待用户确认期间可能已经覆盖或接回这份草稿，只移除当时看到的那一份。 */
export function discardDraft(draft: InterruptedDraft) {
  const drafts = useDrafts.getState()
  if (drafts.includes(draft)) publish(drafts.filter((d) => d !== draft))
}

export function interruptedDraft(owner: string, canvasId: string, syncEpoch: string) {
  const matches = (d: InterruptedDraft) =>
    d.owner === owner && d.canvasId === canvasId && d.syncEpoch === syncEpoch
  return {
    keep(doc: Y.Doc) {
      const draft = {
        revision: ++revision,
        owner,
        canvasId,
        syncEpoch,
        savedAt: Date.now(),
        update: Y.encodeStateAsUpdate(doc),
      }
      publish([draft, ...useDrafts.getState().filter((d) => !matches(d))])
    },
    restore(doc: Y.Doc) {
      const draft = useDrafts.getState().find(matches)
      if (!draft) return false
      // 在 watchDocSync 开始跟踪后回放，仍算本机改动，只有确认保存后才解除编辑器的离开保护。
      Y.applyUpdate(doc, draft.update)
      discardDraft(draft)
      return true
    },
  }
}
