import { MEDIA_REMOVAL_LIMIT, type MediaLibraryPage, type MediaSourcesPage } from '@plein/protocol'
import { request } from '../../api/http'

/** 素材与检查点共用统一的请求层：鉴权失效、网络中断、错误响应的处理只有一份。 */
export const mediaRequest = request

export function mediaQuery(values: Record<string, string | number | undefined>) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values))
    if (value !== undefined && value !== '') params.set(key, String(value))
  return params.toString()
}

export const mediaApi = {
  list: (
    values: {
      projectId?: string
      kind?: string
      q?: string
      adopted?: '1'
      removed?: '1'
      cursor?: string
    },
    signal?: AbortSignal,
  ) => mediaRequest<MediaLibraryPage>(`/api/assets?${mediaQuery(values)}`, { signal }),
  async setRemoved(ids: string[], removed: boolean) {
    const changed: string[] = []
    for (let offset = 0; offset < ids.length; offset += MEDIA_REMOVAL_LIMIT) {
      const batch = ids.slice(offset, offset + MEDIA_REMOVAL_LIMIT)
      try {
        const result = await mediaRequest<{ ids: string[] } | undefined>('/api/assets/removal', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: batch, removed, returnChanged: true }),
        })
        // 旧服务端只回 204。
        changed.push(...(result?.ids ?? batch))
      } catch (reason) {
        return { changed, processed: offset, error: (reason as Error).message }
      }
    }
    return { changed, processed: ids.length, error: null }
  },
  sources: (assetId: string, cursor?: string, signal?: AbortSignal) =>
    mediaRequest<MediaSourcesPage>(`/api/assets/${assetId}/sources?${mediaQuery({ cursor })}`, {
      signal,
    }),
}
