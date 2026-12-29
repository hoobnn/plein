import type {
  CanvasCheckpoint,
  CheckpointDetail,
  CheckpointPage,
  CheckpointRestored,
  CreateCheckpoint,
} from '@plein/protocol'
import { json, request } from '../../api/http'
import { submitAfterSync } from '../../canvas/submitAfterSync'
import { mediaQuery } from '../media-library/client'

export const checkpointApi = {
  list: (projectId: string, cursor?: string, signal?: AbortSignal) =>
    request<CheckpointPage>(`/api/projects/${projectId}/checkpoints?${mediaQuery({ cursor })}`, {
      signal,
    }),
  detail: (id: string, signal?: AbortSignal) =>
    request<CheckpointDetail>(`/api/checkpoints/${id}`, { signal }),
  create: (canvasId: string, body: CreateCheckpoint, signal?: AbortSignal) =>
    request<CanvasCheckpoint>(`/api/canvases/${canvasId}/checkpoints`, {
      ...json('POST', body),
      signal,
    }),
  restore: (id: string) =>
    request<CheckpointRestored>(`/api/checkpoints/${id}/restore`, json('POST', {})),
  remove: (id: string) => request<void>(`/api/checkpoints/${id}`, { method: 'DELETE' }),
}

/** 只重试明确未保存的 sync_pending；网络结果未知时不盲目再创建一份。 */
export async function saveSynchronizedCheckpoint(options: {
  canvasId: string
  body: CreateCheckpoint
  signal: AbortSignal
  connected(): boolean
  current(): boolean
  onWaiting(): void
  submit?: typeof checkpointApi.create
}) {
  return submitAfterSync({
    ...options,
    submit: () =>
      (options.submit ?? checkpointApi.create)(options.canvasId, options.body, options.signal),
  })
}
