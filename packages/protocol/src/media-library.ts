import { z } from 'zod'
import type { Asset } from './assets'

export const MEDIA_SEARCH_MAX_LENGTH = 200
export const MEDIA_REMOVAL_LIMIT = 500

export const MediaLibraryQuery = z.object({
  projectId: z.string().min(1).max(100).optional(),
  kind: z.enum(['image', 'video', 'audio']).optional(),
  /** 只列正在采用的素材，不含落选的版本 */
  adopted: z.literal('1').optional(),
  /** 只列从素材列表删除的 */
  removed: z.literal('1').optional(),
  q: z.string().trim().max(MEDIA_SEARCH_MAX_LENGTH).default(''),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})
export type MediaLibraryQuery = z.infer<typeof MediaLibraryQuery>

export const RemoveMedia = z.object({
  ids: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .min(1)
    .max(MEDIA_REMOVAL_LIMIT),
  /** false 时恢复显示 */
  removed: z.boolean(),
  /** 请求返回实际变更的 ID 用于撤销，省略时仍返回 204。 */
  returnChanged: z.boolean().optional(),
})
export type RemoveMedia = z.infer<typeof RemoveMedia>

export interface MediaSource {
  type: 'canvas' | 'job' | 'library' | 'checkpoint'
  id: string
  locator: string
  projectId: string | null
  canvasId: string | null
  nodeId: string | null
  resultId: string | null
  label: string
  createdAt: number
  adopted: boolean
  /** 有现存的画布节点可以定位；任务或检查点本身仍可读取。 */
  locatable: boolean
}

export interface MediaLibraryItem extends Asset {
  /** 给人看的名称：生成的素材用镜头或主体命名，导入的保留文件名 */
  title: string
  sourceCount: number
  sources: MediaSource[]
}

export interface MediaLibraryPage {
  items: MediaLibraryItem[]
  nextCursor: string | null
}

export interface MediaSourcesPage {
  items: MediaSource[]
  nextCursor: string | null
}
