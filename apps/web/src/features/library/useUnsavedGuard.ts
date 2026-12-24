import { useCallback, useRef } from 'react'
import { confirmDialog } from '../../ui/Dialog'

/** 离开还没保存的编辑页前问一次；返回、关闭、Esc、点遮罩和换类别共用同一处判断。 */
export function useUnsavedGuard() {
  const unsaved = useRef(false)
  const asking = useRef(false)
  const onUnsavedChange = useCallback((value: boolean) => {
    unsaved.current = value
  }, [])
  const leave = useCallback(async (go: () => void) => {
    if (asking.current) return
    if (unsaved.current) {
      asking.current = true
      const ok = await confirmDialog({
        title: '放弃未保存的修改？',
        message: '刚才填写的内容还没有保存，离开后不能找回。',
        confirmLabel: '放弃修改',
        cancelLabel: '继续编辑',
        danger: true,
      }).finally(() => {
        asking.current = false
      })
      if (!ok) return
      unsaved.current = false
    }
    go()
  }, [])
  return { onUnsavedChange, leave }
}
