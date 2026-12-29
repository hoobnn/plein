import type { Canvas } from '@plein/protocol'

/** 同名画布按创建先后编号，菜单每组只排序一次。 */
export function canvasTitleSuffixes(canvases: readonly Canvas[]) {
  const groups = new Map<string, Canvas[]>()
  for (const canvas of canvases) {
    const { title } = canvas
    const group = groups.get(title)
    if (group) group.push(canvas)
    else groups.set(title, [canvas])
  }
  const suffixes = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    group.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    group.forEach((canvas, index) => suffixes.set(canvas.id, `第 ${index + 1} 张`))
  }
  return suffixes
}
