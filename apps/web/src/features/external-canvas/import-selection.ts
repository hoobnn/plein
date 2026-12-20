import {
  EXTERNAL_IMPORT_LIMIT,
  EXTERNAL_MEDIA_BATCH_LIMIT,
  externalMediaPath,
  type ExternalMediaBatchReceipt,
  type ExternalTarget,
  type ExternalPreview,
  type ExternalRow,
  type RemoteMedia,
} from '@plein/protocol'
import { api } from '../../api/client'
import { json, request } from '../../api/http'

export async function transferMedia(
  canvasId: string,
  ref: ExternalTarget,
  media: RemoteMedia,
  localAssetId?: string,
  signal?: AbortSignal,
) {
  return request(externalMediaPath(canvasId, localAssetId ? 'replace' : 'import'), {
    ...json('POST', { ...ref, nodeId: media.nodeId, assetId: media.assetId, localAssetId }),
    signal,
  })
}

export function listMedia(
  canvasId: string,
  target: ExternalTarget,
  signal: AbortSignal,
  nodeIds?: string[],
) {
  return request<RemoteMedia[]>(externalMediaPath(canvasId, 'list'), {
    ...json('POST', { provider: target.provider, target: target.target, nodeIds }),
    signal,
  })
}

export const writeTarget = ({ provider, target, resolvedTarget }: ExternalPreview) => ({
  provider,
  target,
  ...(resolvedTarget && { expectTarget: resolvedTarget }),
})
export const mediaTarget = ({ provider, target, resolvedTarget }: ExternalPreview) => ({
  provider,
  target: resolvedTarget ?? target,
})

export type MediaSelection = RemoteMedia[] | 'all' | 'selected'

export async function importSelection(
  canvasId: string,
  preview: ExternalPreview,
  rows: ExternalRow[],
  media: MediaSelection,
  signal: AbortSignal,
  report: (message: string) => void,
) {
  let nodes = 0
  let assets = 0
  let reused = 0
  let failed = 0
  const failures = new Set<string>()
  const source = mediaTarget(preview)
  try {
    for (let i = 0; i < rows.length; i += EXTERNAL_IMPORT_LIMIT) {
      signal.throwIfAborted()
      report(`正在导入新增节点（${nodes}/${rows.length}）…`)
      const batch = rows.slice(i, i + EXTERNAL_IMPORT_LIMIT)
      const result = await api.externalCanvasPullNew(
        canvasId,
        {
          ...writeTarget(preview),
          rows: batch.map(({ rowId, revision }) => ({ rowId, revision })),
        },
        signal,
      )
      nodes += result.imported
    }
    signal.throwIfAborted()
    let items: RemoteMedia[]
    if (media === 'all') {
      report('正在读取线上素材…')
      items = await listMedia(canvasId, source, signal)
    } else if (media === 'selected') {
      const ids = new Set(
        rows.flatMap((row) => (row.remoteId && row.kind !== 'text' ? [row.remoteId] : [])),
      )
      report('正在读取所选节点的素材…')
      items = ids.size
        ? (
            await listMedia(
              canvasId,
              source,
              signal,
              ids.size <= EXTERNAL_MEDIA_BATCH_LIMIT ? [...ids] : undefined,
            )
          ).filter((item) => ids.has(item.nodeId))
        : []
    } else {
      items = media
    }
    for (let start = 0; start < items.length; start += EXTERNAL_MEDIA_BATCH_LIMIT) {
      signal.throwIfAborted()
      report(`正在导入素材（${assets + reused + failed}/${items.length}）…`)
      const receipt = await request<ExternalMediaBatchReceipt>(
        externalMediaPath(canvasId, 'import-batch'),
        {
          ...json('POST', {
            ...writeTarget(preview),
            items: items
              .slice(start, start + EXTERNAL_MEDIA_BATCH_LIMIT)
              .map(({ nodeId, assetId }) => ({ nodeId, assetId })),
          }),
          signal,
        },
      )
      assets += receipt.imported
      reused += receipt.reused
      failed += receipt.failures.length
      for (const failure of receipt.failures) failures.add(failure.message)
    }
    if (failed) throw new Error(`${failed} 份素材导入失败。${[...failures].join(' ')}`)
    return { nodes, assets, reused }
  } catch (error) {
    throw new Error(
      `已确认导入 ${nodes} 个节点、${assets} 份素材。${reused ? `已复用 ${reused} 份素材。` : ''}请重新读取后核对。${(error as Error).message}`,
    )
  }
}
