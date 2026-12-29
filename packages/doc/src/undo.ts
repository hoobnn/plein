import type { PleinDoc } from './doc'

/** 只对一次同步操作有效。后续本地编辑、撤销或重做都会使凭据失效。 */
export interface UndoStep {
  stale(): boolean
  revert(): boolean
}

/** 为提示上的“撤销”单独分步。空操作、未受跟踪的写入或跨多步的命令不提供撤销入口。 */
export function captureUndoStep<T>(doc: PleinDoc, edit: () => T): { value: T; step?: UndoStep } {
  const { undo } = doc
  const before = undo.undoStack.length
  undo.stopCapturing()
  let value: T
  try {
    value = edit()
  } finally {
    undo.stopCapturing()
  }
  const item = undo.undoStack.at(-1)
  if (!item || undo.undoStack.length !== before + 1) return { value }

  // 新的本地编辑会清空重做栈。若已有重做项，说明之后又撤过别的操作。
  const stale = () => undo.undoStack.at(-1) !== item || undo.canRedo()
  const revert = () => {
    if (doc.readOnly || stale()) return false
    // Yjs 默认会跳过被协作覆盖的空操作。只给它当前一项，防止越过本次命令。
    const stack = undo.undoStack
    const earlier = stack.splice(0, stack.length - 1)
    try {
      return undo.undo() === item
    } finally {
      for (const entry of stack) earlier.push(entry)
      stack.length = 0
      for (const entry of earlier) stack.push(entry)
    }
  }
  return { value, step: { stale, revert } }
}
