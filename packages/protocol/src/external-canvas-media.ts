import { z } from 'zod'
import { ExternalTarget } from './external-canvas'

export const RemoteMedia = z.object({
  nodeId: z.string().min(1).max(2048),
  assetId: z.string().min(1).max(2048),
  kind: z.enum(['image', 'video', 'audio']),
  title: z.string(),
  audioNode: z.literal(true).optional(),
  replaceable: z.boolean().optional(),
})
export type RemoteMedia = z.infer<typeof RemoteMedia>
export const ExternalMediaImport = ExternalTarget.extend({
  nodeId: RemoteMedia.shape.nodeId,
  assetId: RemoteMedia.shape.assetId,
})
export const EXTERNAL_MEDIA_BATCH_LIMIT = 16
export const ExternalMediaImportBatch = ExternalTarget.extend({
  expectTarget: ExternalTarget.shape.target.optional(),
  items: z
    .array(ExternalMediaImport.pick({ nodeId: true, assetId: true }))
    .min(1)
    .max(EXTERNAL_MEDIA_BATCH_LIMIT),
})
export interface ExternalMediaBatchReceipt {
  imported: number
  reused: number
  failures: { nodeId: string; assetId: string; message: string }[]
}
export const ExternalMediaReplace = ExternalMediaImport.extend({
  localAssetId: z.string().regex(/^[a-f0-9]{64}$/),
})
export const ExternalMediaPublish = ExternalTarget.extend({
  expectTarget: ExternalTarget.shape.target.optional(),
  localAssetId: ExternalMediaReplace.shape.localAssetId,
})
export const ExternalMediaLookup = ExternalMediaPublish.pick({ localAssetId: true })
export type ExternalMediaReceipt =
  | {
      provider: 'jimeng-canvas'
      target: string
      scope: 'project'
      resourceId: string
      sourceProjectId: string
      nodeId?: string
    }
  | { provider: 'kling-canvas'; target: string; scope: 'canvas'; nodeId: string; assetId: string }
  | { provider: 'jimeng-novel'; target: string; scope: 'space'; teamId: string; assetId: string }
export const externalMediaPath = (
  canvasId: string,
  action: 'list' | 'import' | 'import-batch' | 'replace' | 'publish' | 'upload' | 'receipts',
) => `/api/canvases/${encodeURIComponent(canvasId)}/external/media/${action}`
