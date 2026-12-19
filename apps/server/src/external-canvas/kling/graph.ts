import { z } from 'zod'
import type { RemoteMedia } from '@plein/protocol'
import type { RemoteGroup, RemoteItem, SyncFields } from '../provider'

export const klingOrigin = 'https://klingai.com'
export const klingCanvasUrl = klingOrigin + '/app/creations/canvas'
export const graphPath = '/api/creation/v4/canvas-graphs/'
const projectId = z.string().regex(/^[1-9]\d{0,19}$/)
const id = z.string().min(1).max(2048)
const projectPage = z.object({
  items: z.array(z.object({ id: projectId, name: z.string(), status: z.number().optional() })),
  pcursor: z.string().nullish(),
})
const list = z.object({ pinned: projectPage.optional(), normal: projectPage })
export function klingProjects(data: unknown) {
  const { pinned, normal } = list.parse(data)
  const projects = new Map<string, string>()
  for (const item of [...(pinned?.items ?? []), ...normal.items]) {
    // The site reserves an empty workspace while opening the editor.
    if (item.status !== 1) projects.set(item.id, item.name)
  }
  return Array.from(projects, ([id, title]) => ({ id, title }))
}

const node = z.object({
  id,
  nodeType: z.string(),
  parentId: z.string().nullish(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  zIndex: z.number().optional(),
  label: z.string().nullish(),
  text: z.string().nullish(),
  show: z.boolean().optional(),
  infoData: z.record(z.string(), z.unknown()).nullish(),
})
export const graphSchema = z.object({
  graphId: projectId,
  version: z.number().int().nonnegative(),
  nodes: z.array(node).max(50000),
  coverScale: z.number().positive().max(100).nullish(),
})
export type KlingGraph = z.infer<typeof graphSchema>
type Node = z.infer<typeof node>

// A Kling note has a single text field. Preserve plain notes, including their initial whitespace.
export function readNote(text: string): SyncFields {
  const heading = /^# ([^\r\n]*)\r?\n\r?\n/.exec(text)
  return heading ? { title: heading[1]!, text: text.slice(heading[0].length) } : { title: '', text }
}

export function writeNote({ title, text }: SyncFields) {
  if (/[\r\n]/.test(title)) throw new Error('可灵便签标题请使用单行文字。')
  if (!title.trim() && !text.trim()) throw new Error('可灵便签不能为空。')
  return title || /^# [^\r\n]*\r?\n\r?\n/.test(text) ? `# ${title}\n\n${text}` : text
}

export function graphLayout(n: Node, scale: number) {
  return {
    x: n.x * scale,
    y: n.y * scale,
    ...(n.width > 0 && { width: n.width * scale }),
    ...(n.height > 0 && { height: n.height * scale }),
    ...(n.zIndex !== undefined && { zIndex: n.zIndex }),
  }
}

const mediaInfo = z.object({
  materialId: id,
  contentType: z.enum(['image', 'audio', 'video']),
  resource: z.object({ resource: z.string().min(1) }),
  upload: z.object({ name: z.string().optional() }).nullish(),
  prompt: z.string().nullish(),
})

export interface KlingFile {
  media: RemoteMedia
  url: string
  filename?: string
}

export function klingResource(value: string) {
  const url = URL.parse(value)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !/^(?:[a-z0-9-]+\.)+klingai\.com$/.test(url.hostname)
  )
    return
  return url.href
}

/** Collapse GROUP → slot → ASSET into a card with versions. Never expose signed URLs in the API. */
export function decodeGraph(graph: KlingGraph) {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]))
  if (nodes.size !== graph.nodes.length) throw new Error('可灵返回了重复的画布节点，请刷新。')
  const scale = graph.coverScale ?? 1
  const items = new Map<string, RemoteItem>()
  const files = new Map<string, KlingFile>()
  const groups = new Map<string, RemoteGroup>()
  const add = (n: Node, card: Omit<RemoteItem, 'layout' | 'id'>) => {
    if (items.has(n.id)) return
    const parent = n.parentId && nodes.get(n.parentId)
    const groupId = parent && parent.nodeType === 'FRAME' ? parent.id : undefined
    if (groupId && parent) {
      const group = groups.get(groupId) ?? {
        id: groupId,
        title: parent.label || '可灵分组',
        members: [] as string[],
        layout: graphLayout(parent, scale),
      }
      group.members.push(n.id)
      groups.set(groupId, group)
    }
    items.set(n.id, { ...card, id: n.id, layout: graphLayout(n, scale), groupId })
  }
  for (const n of graph.nodes) {
    if (n.nodeType === 'NOTE' && n.show !== false) {
      add(n, { kind: 'text', fields: readNote(n.text ?? ''), editable: !n.parentId })
      continue
    }
    if (n.nodeType === 'TEXT' && n.show !== false && typeof n.text === 'string') {
      add(n, { kind: 'text', fields: { title: n.label ?? '', text: n.text }, editable: false })
      continue
    }
    if (n.nodeType !== 'ASSET') continue
    const parsed = mediaInfo.safeParse(n.infoData)
    if (!parsed.success) continue
    const info = parsed.data
    let card = n
    const visited = new Set([n.id])
    while (card.parentId) {
      const parent = nodes.get(card.parentId)
      if (!parent || parent.nodeType !== 'GROUP') break
      if (visited.has(parent.id) || visited.size > 32) throw new Error('可灵画布的节点层级异常。')
      visited.add(parent.id)
      card = parent
    }
    if (card.show === false) continue
    const kind = info.contentType
    const title = card.label || info.upload?.name || n.label || '可灵素材'
    add(card, { kind, fields: { title, text: info.prompt ?? '' }, editable: false })
    const url = klingResource(info.resource.resource)
    if (!url) continue
    const media = { nodeId: card.id, assetId: info.materialId, kind, title }
    files.set(JSON.stringify([card.id, info.materialId]), {
      media,
      url,
      filename: info.upload?.name,
    })
  }
  return {
    items: Array.from(items.values()),
    files: Array.from(files.values()),
    groups: Array.from(groups.values()),
  }
}
