import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { ExternalPlatform, type ExternalMediaReceipt, type ExternalTarget } from '@plein/protocol'
import type { DB } from '../storage/db'
import { externalMediaExports as table } from '../storage/schema'
import { parseNovelTarget } from './targets'
import type { PublishedMedia } from './media-provider'

export function mediaExportStore(
  db: DB,
  key: { canvasId: string; provider: ExternalPlatform; target: string; localAssetId: string },
) {
  const where = and(
    eq(table.canvasId, key.canvasId),
    eq(table.provider, key.provider),
    eq(table.target, key.target),
    eq(table.localAssetId, key.localAssetId),
  )
  return {
    begin() {
      db.insert(table)
        .values({ ...key, operationId: randomUUID() })
        .onConflictDoNothing()
        .run()
      return db.select().from(table).where(where).get()!
    },
    recordUpload(operationId: string, assetId: string) {
      const updated = db
        .update(table)
        .set({ remoteAssetId: assetId })
        .where(and(where, eq(table.operationId, operationId)))
        .run()
      if (updated.changes !== 1) throw new Error('素材上传记录已变化，请刷新核对。')
    },
    confirm(operationId: string, result: PublishedMedia) {
      const updated = db
        .update(table)
        .set({ remoteNodeId: result.nodeId, remoteAssetId: result.assetId })
        .where(and(where, eq(table.operationId, operationId)))
        .run()
      if (updated.changes !== 1) throw new Error('素材导出记录已变化，请刷新核对。')
    },
  }
}

export function uploadReceipt(
  { provider, target }: ExternalTarget,
  assetId: string,
  nodeId?: string | null,
): ExternalMediaReceipt {
  if (provider === 'jimeng-canvas')
    return {
      provider,
      target,
      scope: 'project',
      resourceId: assetId,
      sourceProjectId: target,
      ...(nodeId ? { nodeId } : {}),
    }
  if (provider === 'jimeng-novel') {
    const { teamId } = parseNovelTarget(target)
    if (!teamId) throw new Error('短剧上传记录缺少空间。')
    return { provider, target, scope: 'space', teamId, assetId }
  }
  if (provider === 'kling-canvas' && nodeId)
    return { provider, target, scope: 'canvas', nodeId, assetId }
  throw new Error('该渠道缺少线上节点回执')
}

export function uploadReceipts(db: DB, canvasId: string, localAssetId: string) {
  return db
    .select()
    .from(table)
    .where(and(eq(table.canvasId, canvasId), eq(table.localAssetId, localAssetId)))
    .orderBy(table.provider, table.target)
    .all()
    .flatMap(({ provider, target, remoteAssetId, remoteNodeId }) => {
      const channel = ExternalPlatform.safeParse(provider)
      return remoteAssetId && channel.success
        ? [uploadReceipt({ provider: channel.data, target }, remoteAssetId, remoteNodeId)]
        : []
    })
}
