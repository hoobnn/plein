import { isEditableTarget } from '@plein/canvas-core'
import { composingKey } from '@plein/canvas-core/keyboard'

/** 工作室页面的快捷键：打字、输入法组词、弹窗和菜单打开时都不抢键。 */
export const plainKey = (event: KeyboardEvent) =>
  !event.defaultPrevented &&
  !composingKey(event) &&
  !isEditableTarget(event.target) &&
  !overlayOpen() &&
  !(event.target instanceof Element && event.target.closest('.ui-seg, [role=slider], video'))

/** 下拉框用过一次后会留在页面里，只是隐藏着，不算打开 */
export const overlayOpen = () =>
  [
    ...document.querySelectorAll(
      ':is([role=dialog], [role=alertdialog], [role=menu], [role=listbox]):not([data-plein-exiting])',
    ),
  ].some((el) => el.checkVisibility())
