import { PackageJob } from '@plein/protocol'
import { z } from 'zod'
import { sha256 } from '../hash'
import type { DB } from '../storage/db'
import { CheckpointStore } from './store'
import { documentReferences, readDocument } from '../media-index/references'

export interface CheckpointRow {
  id: string
  owner_id: string
  project_id: string
  source_canvas_id: string | null
  scope_canvas_id: string | null
  missing_assets: string | null
  source_canvas_title: string
  name: string
  state: Buffer
  history: string
  created_at: number
  content_hash: string
}

export type CheckpointSummaryRow = Omit<
  CheckpointRow,
  'state' | 'history' | 'content_hash' | 'scope_canvas_id'
>

/** 旧版若已删源，只能信任保存时明确属于同一张画布的运行记录，不能从外部片段猜测。 */
export function checkpointScope(scope: string | null | undefined, history: PackageJob[]) {
  const first = history[0]?.canvasId
  return scope ?? (first && history.every((job) => job.canvasId === first) ? first : null)
}

export const CheckpointArchive = z.object({
  version: z.literal(1),
  state: z
    .string()
    .min(1)
    .max(96 * 1024 * 1024),
  history: z.array(PackageJob).max(100_000),
})
export type CheckpointArchive = z.infer<typeof CheckpointArchive>

export function checkpointArchive(row: CheckpointRow): CheckpointArchive {
  return {
    version: 1,
    state: Buffer.from(row.state).toString('base64'),
    history: JSON.parse(row.history),
  }
}

export function parseCheckpointArchive(value: unknown): CheckpointArchive {
  const archive = CheckpointArchive.parse(value)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(archive.state)) throw new Error('检查点文档编码无效')
  readDocument(Buffer.from(archive.state, 'base64'), () => {})
  return archive
}

export function checkpointRows(db: DB, owner: string, projectId: string): CheckpointRow[] {
  return db.$client
    .prepare(
      'SELECT * FROM canvas_checkpoints WHERE owner_id=? AND project_id=? ORDER BY created_at,id',
    )
    .all(owner, projectId) as CheckpointRow[]
}

/**
 * 保存时不在库里的显式引用不能写入 checkpoint_assets，但以后可能按同一哈希补回。
 * 列表与媒体索引都要读到这些引用。旧库首次使用时才读取快照，损坏的条目单独跳过。
 */
export function checkpointMissingAssets(
  db: DB,
  row: Pick<CheckpointSummaryRow, 'id' | 'owner_id' | 'missing_assets'>,
  pinned: ReadonlySet<string>,
): string[] {
  if (row.missing_assets !== null) {
    try {
      const list = JSON.parse(row.missing_assets)
      if (Array.isArray(list)) return list.filter((id) => typeof id === 'string')
    } catch {
      // 索引不可读时尝试从原快照恢复。
    }
  }
  const store = new CheckpointStore(db)
  const full = store.row(row.owner_id, row.id)
  if (!full || sha256(full.state) !== full.content_hash) return []
  let missing: string[]
  try {
    missing = checkpointAssetIds(full.state, (id) => pinned.has(id)).missing
  } catch {
    return []
  }
  store.indexMissing(full, missing)
  return missing
}

export function checkpointAssetIds(state: Uint8Array, owns: (id: string) => boolean) {
  const refs = readDocument(state, documentReferences)
  const unique = new Map<string, boolean>()
  for (const ref of refs) unique.set(ref.assetId, ref.explicit || !!unique.get(ref.assetId))
  const ids: string[] = [],
    missing: string[] = []
  for (const [id, explicit] of unique) {
    if (owns(id)) ids.push(id)
    else if (explicit) missing.push(id)
  }
  return { ids, missing }
}
