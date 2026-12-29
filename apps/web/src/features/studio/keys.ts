import { isEditableTarget } from '@plein/canvas-core'
import { composingKey } from '@plein/canvas-core/keyboard'

/** 工作室页面的快捷键：输入控件和组合输入、弹窗及菜单优先处理按键。 */
export const plainKey = (event: KeyboardEvent) =>
  !event.defaultPrevented &&
  !composingKey(event) &&
  !isEditableTarget(event.target) &&
  !overlayOpen() &&
  !(
    event.target instanceof Element &&
    event.target.closest('.ui-seg, [role=combobox], [role=slider], video')
  )

/** 下拉框用过一次后会留在页面里，只是隐藏着，不算打开 */
export const overlayOpen = () =>
  [
    ...document.querySelectorAll(
      ':is([role=dialog], [role=alertdialog], [role=menu], [role=listbox]):not([data-plein-exiting])',
    ),
  ].some((el) => el.checkVisibility())
