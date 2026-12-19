import type { CanvasElement } from '../types'

/** 剧本沿用 Markdown 的 Y.Text 和文本输出，标记只决定画布展示与默认编辑器。 */
export function isScriptDocument(element?: Pick<CanvasElement, 'kind' | 'params'>) {
  return element?.kind === 'markdown' && element.params?.documentType === 'script'
}

export function scriptDocument(text = '') {
  return { kind: 'markdown' as const, params: { documentType: 'script' }, text, w: 440, h: 280 }
}
