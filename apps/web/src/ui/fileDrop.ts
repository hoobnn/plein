/**
 * 从系统拖文件进来：能接收的位置（标了 data-file-drop）在拖到上面时亮起；
 * 其余位置显示「不能放」，松手也不会让浏览器离开当前页面去打开那个文件。
 */
export function installFileDrop(target: Window = window) {
  let lit: Element | null = null
  const light = (next: Element | null) => {
    if (lit === next) return
    lit?.removeAttribute('data-file-over')
    next?.setAttribute('data-file-over', '')
    lit = next
  }
  const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')
  const over = (event: DragEvent) => {
    if (!hasFiles(event)) return
    const zone =
      event.target instanceof Element
        ? event.target.closest('[data-file-drop]:not(:disabled)')
        : null
    light(zone)
    // 画布等自己处理的地方已经接手
    if (event.defaultPrevented && !zone) return
    event.preventDefault()
    event.dataTransfer!.dropEffect = zone ? 'copy' : 'none'
  }
  const drop = (event: DragEvent) => {
    light(null)
    if (hasFiles(event)) event.preventDefault()
  }
  const leave = (event: DragEvent) => {
    if (!event.relatedTarget) light(null)
  }
  target.addEventListener('dragover', over)
  target.addEventListener('drop', drop)
  target.addEventListener('dragleave', leave)
  return () => {
    light(null)
    target.removeEventListener('dragover', over)
    target.removeEventListener('drop', drop)
    target.removeEventListener('dragleave', leave)
  }
}
