import { currentResult } from '@plein/doc'
import { create } from 'zustand'
import { useCanvas } from '../../stores/canvas'
import { isBusy, type StudioShot, takesOf } from './model'
import type { Stage } from './store'

/**
 * 审稿：新做好的画面和视频排成「待看」，看一个定一个。
 * 看过哪些只记在本机，不进文档；定稿就是正在用的那一版，没有另外的审批状态。
 */
interface ReviewStore {
  canvasId: string | null
  /** 节点 id → 看过的最新一版 */
  seen: Readonly<Record<string, string>>
}

export const useReview = create<ReviewStore>(() => ({ canvasId: null, seen: {} }))

const storageKey = (canvasId: string) => `plein:seen:v1:${canvasId}`

const save = (canvasId: string, seen: Record<string, string>) => {
  useReview.setState({ canvasId, seen })
  try {
    localStorage.setItem(storageKey(canvasId), JSON.stringify(seen))
  } catch {
    // 存不下就只在本次有效
  }
}

export const newestOf = (shot: StudioShot, stage: Stage) => takesOf(shot[stage], stage)[0]

const allSeen = (shots: readonly StudioShot[]) =>
  Object.fromEntries(
    shots.flatMap((shot) =>
      (['image', 'video'] as const).flatMap((stage) => {
        const newest = newestOf(shot, stage)
        return newest ? [[shot[stage]!.id, newest.id]] : []
      }),
    ),
  )

/** 打开画布时读回记录；第一次打开的老项目，已有的内容都算看过。 */
export function openReview(canvasId: string, shots: readonly StudioShot[]) {
  if (useReview.getState().canvasId === canvasId) return
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey(canvasId)) ?? 'null') as unknown
    if (stored && typeof stored === 'object')
      return useReview.setState({ canvasId, seen: stored as Record<string, string> })
  } catch {
    // 记录坏了就当第一次打开
  }
  save(canvasId, allSeen(shots))
}

/** 这一镜有没有新东西要看；有了更新的视频，旧画面就不用再看。 */
export function pendingStage(
  shot: StudioShot,
  seen: Readonly<Record<string, string>>,
): Stage | undefined {
  const video = newestOf(shot, 'video')
  if (video && seen[shot.video!.id] !== video.id) return 'video'
  const image = newestOf(shot, 'image')
  if (!image || seen[shot.image!.id] === image.id) return undefined
  return isBusy(shot.video) || (video && video.at >= image.at) ? undefined : 'image'
}

/** 画面后来换过，视频还是用旧画面做的 */
export function outdatedVideo(shot: StudioShot) {
  const image = shot.image && currentResult(shot.image)
  const video = shot.video && currentResult(shot.video)
  return !!image && !!video && !isBusy(shot.video) && image.at > video.at
}

/** 撤回这次的确认：用户在后面的确认框里取消了 */
export function restoreSeen(before: Readonly<Record<string, string>>) {
  const { canvasId } = useReview.getState()
  if (canvasId && canvasId === useCanvas.getState().canvasId) save(canvasId, { ...before })
}

export function markSeen(shots: readonly StudioShot[], stage?: Stage) {
  const { canvasId, seen } = useReview.getState()
  if (!canvasId || canvasId !== useCanvas.getState().canvasId) return
  const next = { ...seen }
  for (const shot of shots)
    for (const one of stage ? [stage] : (['image', 'video'] as const)) {
      const newest = newestOf(shot, one)
      if (newest) next[shot[one]!.id] = newest.id
    }
  save(canvasId, next)
}
