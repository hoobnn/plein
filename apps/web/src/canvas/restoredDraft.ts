import type * as Y from 'yjs'
import { useCanvas } from '../stores/canvas'
import { choiceDialog } from '../ui/Dialog'
import { downloadBlob } from '../ui/download'

/** 人可读的画布内容，包含素材引用。旧文档只用于核对，不把旧删除集写回已恢复的画布。 */
export function exportDraft(doc: Y.Doc, canvasId: string) {
  const state = {
    canvasId,
    meta: doc.getMap('meta').toJSON(),
    elements: doc.getMap('elements').toJSON(),
    edges: doc.getMap('edges').toJSON(),
  }
  const blob = new Blob([JSON.stringify(state, null, 2)], {
    type: 'application/json;charset=utf-8',
  })
  downloadBlob(blob, `恢复前的画布-${canvasId}.json`)
}

export async function reviewRestoredDraft(canvasId: string, doc?: Y.Doc) {
  const choice = await choiceDialog({
    title: '工作区已从备份恢复',
    message:
      '本页保留的是恢复前的内容，后续改动也不会同步。可以先下载画布内容核对，JSON 文件包含文字和素材引用，不含素材文件。',
    confirmLabel: '打开恢复后的画布',
    alternateLabel: '下载旧稿',
    cancelLabel: '留在旧页面',
    initialFocus: 'alternate',
  })
  const current = useCanvas.getState()
  if (current.canvasId !== canvasId || current.sync !== 'restored' || doc?.isDestroyed) return
  if (choice === true) location.reload()
  if (choice === 'alternate') {
    if (doc?.getMap('meta').size) exportDraft(doc, canvasId)
    else current.notify('还没有可导出的本机画布内容，请稍后重试')
  }
}
