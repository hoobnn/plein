import { type CanvasElement, elementPorts, isScriptDocument } from '@plein/doc'
import { ANIMATIC_TYPE, SEQUENCE_TYPE } from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import type { IconName } from '../ui/icons'
import { findNode } from './nodes'

/** 侧栏图层与故事板共用的元素分类：按元素产出的内容类型 */
export type OutlineType = 'frame' | 'text' | 'image' | 'video' | 'audio' | 'other'

export const OUTLINE_TYPES: Array<{ type: OutlineType; label: string; icon: IconName }> = [
  { type: 'frame', label: '分组', icon: 'folder' },
  { type: 'text', label: '文本', icon: 'doc' },
  { type: 'image', label: '图片', icon: 'image' },
  { type: 'video', label: '视频', icon: 'video' },
  { type: 'audio', label: '音频', icon: 'audio' },
  { type: 'other', label: '其他', icon: 'json' },
]

export const outlineIcon = (type: OutlineType) => OUTLINE_TYPES.find((t) => t.type === type)!.icon

/** 元素的图标：序列与节奏样片是时间线，不和视频节点共用摄像机图标 */
export function elementIcon(el: CanvasElement, type: OutlineType = outlineType(el)): IconName {
  if (isScriptDocument(el)) return 'pencil'
  return el.nodeType === SEQUENCE_TYPE || el.nodeType === ANIMATIC_TYPE
    ? 'timeline'
    : outlineIcon(type)
}

export function outlineType(el: CanvasElement): OutlineType {
  switch (el.kind) {
    case 'frame':
      return 'frame'
    case 'markdown':
      return 'text'
    case 'image':
    case 'video':
    case 'audio':
      return el.kind
    case 'node': {
      // 节点按第一个输出端口归类
      const out = elementPorts(el)?.outputs[0]?.type
      return out === 'text' || out === 'image' || out === 'video' || out === 'audio' ? out : 'other'
    }
  }
}

const KIND_LABELS: Record<CanvasElement['kind'], string> = {
  image: '图片',
  video: '视频',
  audio: '音频',
  markdown: '文本',
  node: '节点',
  frame: '分组',
}

/**
 * 脱离图层树单独出现时的名称（生成历史、审片、参考素材）：没改过名的节点前面带上所在分组，
 * 「镜头 01 · 画面」一眼分得出是哪一镜，不会一排都叫「生成图片」。
 */
export function outlineFullTitle(
  doc: { get(id: string): CanvasElement | undefined },
  el: CanvasElement,
  catalog: Catalog | null,
) {
  const title = outlineTitle(el, catalog)
  const own = el.name && el.name !== findNode(catalog, el.nodeType)?.title
  const group = own || !el.parentId ? undefined : doc.get(el.parentId)?.name
  return group ? `${group} · ${title}` : title
}

/** 列表里显示的名称：自定义名 → 节点类型名 → Markdown 首行 → 元素类型 */
export function outlineTitle(el: CanvasElement, catalog: Catalog | null) {
  const type = el.kind === 'node' ? findNode(catalog, el.nodeType)?.title : undefined
  // 镜头框里没改过名的节点按用途称呼
  const role = (el.params?.source as { role?: string } | undefined)?.role
  if (!el.name || el.name === type) {
    if (role === 'image') return '画面'
    if (role === 'video') return '视频'
  }
  if (el.name) return el.name
  if (el.kind === 'node') return type ?? el.nodeType ?? '节点'
  if (el.kind === 'markdown' && el.text) {
    const first = el.text
      .trim()
      .split('\n')[0]!
      .replace(/^#+\s*/, '')
    if (first) return first.slice(0, 40)
  }
  return isScriptDocument(el) ? '未命名剧本' : KIND_LABELS[el.kind]
}
