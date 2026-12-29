import type { AssetRef, MediaInfo, MediaService } from '@plein/plugin-sdk'
import { withMediaAbort } from './media'

/** 单次任务内的画面、对白、叠加共用探测结果。限制并发并等所有在途读完才释放任务。 */
export async function probeAssets(
  refs: AssetRef[],
  probe: MediaService['probe'],
  signal: AbortSignal,
): Promise<Map<string, MediaInfo>> {
  const pending = new Map(refs.map((ref) => [ref.assetId, ref]))
  const queue = pending.values()
  const results = new Map<string, MediaInfo>()
  const failed = new AbortController()
  const stop = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal
  async function worker() {
    while (!stop.aborted) {
      const next = queue.next()
      if (next.done) return
      const ref = next.value
      try {
        results.set(ref.assetId, await probe(ref))
      } catch (error) {
        failed.abort(error)
      }
    }
  }
  await withMediaAbort(stop, () =>
    Promise.all(Array.from({ length: Math.min(pending.size, 4) }, worker)),
  )
  stop.throwIfAborted()
  return results
}
