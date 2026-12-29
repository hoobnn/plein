import type { Engine } from '@plein/canvas-core'
import { captureUndoStep } from '@plein/doc'
import { type NoticeAction, useCanvas } from '../stores/canvas'

/** 先执行同步编辑，提示按钮只允许撤销这次编辑。 */
export function undoNotice(
  engine: Engine,
  edit: () => void,
  onRevert?: () => void,
): NoticeAction | undefined {
  const { doc } = engine
  if (doc.readOnly) return
  const { canvasId } = useCanvas.getState()
  const { step } = captureUndoStep(doc, edit)
  if (!step) return
  const current = () => {
    const state = useCanvas.getState()
    return state.engine === engine && state.canvasId === canvasId
  }
  return {
    label: '撤销',
    stale: () => !current() || doc.readOnly || step.stale(),
    run() {
      // 旧按钮可能还在退出动画中，点击时再次校验。
      if (!current()) return
      if (step.revert()) {
        doc.flush()
        onRevert?.()
      } else
        useCanvas
          .getState()
          .notify(doc.readOnly ? '画布已变为只读，无法撤销' : '内容已改变，无法单独撤销这一步')
    },
  }
}
