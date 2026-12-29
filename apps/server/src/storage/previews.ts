import { setImmediate } from 'node:timers/promises'
import { createDoc, primaryResult, SCHEMA_VERSION } from '@plein/doc'
import { API, type Canvas } from '@plein/protocol'
import * as Y from 'yjs'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { DB } from './db'
import { applyUpdates } from '../sync/snapshot'
import { canvasColumns, toCanvas, type CanvasRow } from './canvases'
import { assets, canvasPreviews, canvases, docUpdates } from './schema'

const MAX_COVERS = 4
const PAGE = 32
interface Summary {
  elements: number
  assetIds: string[]
}

function summarize(ydoc: Y.Doc): Summary {
  const doc = createDoc(ydoc, { schedule: () => {} })
  try {
    const generated: Array<{ assetId: string; at: number }> = []
    const imported: string[] = []
    let elements = 0
    for (const el of doc.elements()) {
      elements++
      if (el.kind === 'node') {
        const r = primaryResult(el)
        if (r && (r.value.type === 'image' || r.value.type === 'video'))
          generated.push({ assetId: r.value.assetId, at: r.at })
      } else if ((el.kind === 'image' || el.kind === 'video') && el.assetId) {
        imported.push(el.assetId)
      }
    }
    generated.sort((a, b) => b.at - a.at)
    return { elements, assetIds: [...new Set([...generated.map((g) => g.assetId), ...imported])] }
  } finally {
    doc.destroy()
  }
}

/** 与 doc_updates 同事务保存摘要。纯布局变化复用上一份，不为拖动画布遍历所有元素。 */
export function previewWriter(db: DB) {
  const save = db.$client.prepare(
    'INSERT OR REPLACE INTO canvas_previews(canvas_id,update_id,elements,asset_ids) VALUES (?,?,?,?)',
  )
  const cache = new WeakMap<Y.Doc, { summary?: Summary }>()
  const layout = new Set(['x', 'y', 'w', 'h', 'rotation'])
  return (id: string, revision: number | bigint, ydoc: Y.Doc) => {
    // 创建 PleinDoc 会迁移旧文档。存储钩子不能改写正在落盘的 Y.Doc。
    if (ydoc.getMap('meta').get('schemaVersion') !== SCHEMA_VERSION) return
    let entry = cache.get(ydoc)
    if (!entry) {
      const watched: { summary?: Summary } = {}
      entry = watched
      cache.set(ydoc, watched)
      ydoc.on('afterTransaction', (transaction) => {
        for (const [type, keys] of transaction.changed) {
          if (
            (type as unknown) === ydoc.getMap('elements') ||
            [...keys].some((key) => !key || !layout.has(key))
          ) {
            watched.summary = undefined
            break
          }
        }
      })
    }
    try {
      entry.summary ??= summarize(ydoc)
    } catch {
      // 不支持的文档不写摘要，不能阻止原文档保存。
      return
    }
    save.run(id, revision, entry.summary.elements, JSON.stringify(entry.summary.assetIds))
  }
}

type Row = CanvasRow & {
  revision: number | null
  saved: number | null
  assetIds: string | null
  elements: number | null
}

function savedSummary(row: Row): Summary | undefined {
  if (row.revision === null) return { elements: 0, assetIds: [] }
  if (row.revision !== row.saved || row.assetIds === null || row.elements === null) return
  try {
    const ids: unknown = JSON.parse(row.assetIds)
    if (Array.isArray(ids) && ids.every((id) => typeof id === 'string'))
      return { elements: row.elements, assetIds: ids }
  } catch {
    // 摘要损坏时只重新构建这一张。
  }
}

/** 批量补算旧库、导入和检查点恢复后缺失的摘要。让出线程时不持有查询游标或事务。 */
async function rebuild(db: DB, rows: Row[], summaries: Map<string, Summary>) {
  if (!rows.length) return
  await setImmediate()
  const updates = db
    .select({ id: docUpdates.canvas_id, data: docUpdates.data, revision: docUpdates.id })
    .from(docUpdates)
    .where(
      inArray(
        docUpdates.canvas_id,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(docUpdates.canvas_id), asc(docUpdates.id))
    .all()
  const groups = new Map<string, typeof updates>()
  for (const update of updates) {
    const parts = groups.get(update.id)
    if (parts) parts.push(update)
    else groups.set(update.id, [update])
  }
  const rebuilt: Array<{ id: string; revision: number; elements: number; assetIds: string[] }> = []
  let start = performance.now()
  for (const { id } of rows) {
    const parts = groups.get(id)
    if (!parts?.length) continue
    const ydoc = new Y.Doc()
    try {
      applyUpdates(
        ydoc,
        parts.map((part) => part.data),
      )
      const summary = summarize(ydoc)
      summaries.set(id, summary)
      rebuilt.push({ id, revision: parts.at(-1)!.revision, ...summary })
    } catch {
      // 文档损坏或版本更高时不出缩略图，列表照常返回。
    } finally {
      ydoc.destroy()
    }
    if (performance.now() - start >= 5) {
      await setImmediate()
      start = performance.now()
    }
  }
  if (!rebuilt.length) return
  // 让出期间画布可能被修改或删除，不能覆盖更新的摘要。
  try {
    db.$client
      .prepare(`INSERT OR REPLACE INTO canvas_previews(canvas_id,update_id,elements,asset_ids)
      SELECT value->>'id',value->>'revision',value->>'elements',value->'assetIds'
      FROM json_each(?)
      WHERE value->>'revision'=(SELECT MAX(id) FROM doc_updates WHERE canvas_id=value->>'id')`)
      .run(JSON.stringify(rebuilt))
  } catch (error) {
    // 缓存未写入时仍可返回此次预览，下次再尝试补算。
    console.warn('[previews] 无法保存画布摘要', error)
  }
}

/** 查询当前所有者实际可用的衍生图，不在摘要里缓存可能变化的 URL 或权限。 */
function variants(db: DB, owner: string, ids: string[]) {
  const covers = new Map<string, string>()
  for (let i = 0; i < ids.length; i += 500) {
    const rows = db
      .select({ id: assets.id, variants: assets.variants })
      .from(assets)
      .where(and(eq(assets.owner_id, owner), inArray(assets.id, ids.slice(i, i + 500))))
      .all()
    for (const row of rows) {
      try {
        const list: string[] = JSON.parse(row.variants)
        const v = list.includes('thumb-1024')
          ? 'thumb-1024'
          : list.includes('poster')
            ? 'poster'
            : null
        if (v) covers.set(row.id, API.assetVariant(row.id, v))
      } catch {
        // 缺失衍生图不影响其他封面。
      }
    }
  }
  return covers
}

export type Previewer = ReturnType<typeof previewer>

export function previewer(db: DB) {
  async function read(owner: string, onlyCovers: boolean, projectId?: string) {
    const rows = db
      .select({
        ...canvasColumns,
        revision: sql<
          number | null
        >`(SELECT MAX(id) FROM doc_updates WHERE canvas_id=${canvases.id})`,
        saved: canvasPreviews.update_id,
        elements: canvasPreviews.elements,
        assetIds: canvasPreviews.asset_ids,
      })
      .from(canvases)
      .leftJoin(canvasPreviews, eq(canvasPreviews.canvas_id, canvases.id))
      .where(
        and(
          eq(canvases.owner_id, owner),
          projectId === undefined ? undefined : eq(canvases.project_id, projectId),
        ),
      )
      .orderBy(desc(canvases.updated_at), sql`${canvases}.rowid DESC`)
      .all()
    const projects = new Map<string, string[]>()
    const list: Canvas[] = []
    for (let i = 0; i < rows.length; i += PAGE) {
      const page = rows
        .slice(i, i + PAGE)
        .filter((row) => !onlyCovers || projects.get(row.project_id)?.length !== MAX_COVERS)
      const summaries = new Map<string, Summary>()
      const missing: Row[] = []
      for (const row of page) {
        const summary = savedSummary(row)
        if (summary) summaries.set(row.id, summary)
        else missing.push(row)
      }
      await rebuild(db, missing, summaries)
      const ids = new Set<string>()
      for (const summary of summaries.values()) for (const id of summary.assetIds) ids.add(id)
      const urls = variants(db, owner, [...ids])
      for (const row of page) {
        const summary = summaries.get(row.id)
        const covers = onlyCovers ? (projects.get(row.project_id) ?? []) : []
        for (const id of summary?.assetIds ?? []) {
          if (covers.length === MAX_COVERS) break
          const url = urls.get(id)
          if (url && !covers.includes(url)) covers.push(url)
        }
        if (onlyCovers) projects.set(row.project_id, covers)
        else list.push({ ...toCanvas(row), covers, elements: summary?.elements ?? 0 })
      }
    }
    return { projects, list }
  }
  return {
    projectCovers: async (owner: string) => (await read(owner, true)).projects,
    canvases: async (owner: string, projectId?: string) =>
      (await read(owner, false, projectId)).list,
  }
}
