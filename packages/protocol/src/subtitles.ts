import { z } from 'zod'
import { RecoverJobOptions, type JobRecovery } from './recovery'
import type { SubmissionAudit } from './runs'

export const SubtitleRecognizeRequest = z.object({
  model: z.string().min(1),
  assetIds: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .min(1)
    .max(200),
})
export type SubtitleRecognizeRequest = z.infer<typeof SubtitleRecognizeRequest>

export interface SubtitleRecognizeResult {
  transcripts: Record<string, Array<{ start: number; end: number; text: string }>>
}

export const SubtitleRecognitionLookup = z.object({
  model: z.string().min(1),
  assetId: z.string().regex(/^[0-9a-f]{64}$/),
})
export interface SubtitleRecognitionInfo {
  model: string
  assetId: string
  expected: string
  recovery: JobRecovery
  /** 不含输入、凭据、结果URL的客户端请求与人工恢复核查摘要。 */
  submissionHistory?: SubmissionAudit[]
}
export const SubtitleRecoverRequest = SubtitleRecognitionLookup.extend({
  expected: z.string().min(1),
  operation: RecoverJobOptions,
  /** 传入时续查目标并一并读取这些音频的已完成结果。省略时仅登记恢复操作。 */
  cachedAssetIds: z.array(SubtitleRecognitionLookup.shape.assetId).max(200).optional(),
  confirmedNotAccepted: z.boolean().default(false),
})
export type SubtitleRecoverRequest = z.input<typeof SubtitleRecoverRequest>

export interface SubtitleRecoverResult {
  ok: true
  transcripts?: SubtitleRecognizeResult['transcripts']
}
