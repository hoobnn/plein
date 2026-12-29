import { cutTimes, type ShotCut } from '@plein/nodes'

export const MIN_CUT_SECONDS = 0.5

export const minimumDuration = (cuts?: readonly ShotCut[]) =>
  Math.max(1, (cuts?.length ?? 0) * MIN_CUT_SECONDS)

/** 优先保留按比例算出的切点，同时给每个后续分段留足半秒。末段吸收帧时长的小数余量。 */
export function resizeCuts(cuts: ShotCut[], duration: number): ShotCut[] {
  if (cuts.length < 2) return cuts
  // 切点按十分之一秒计算，避免相邻小数相减后把恰好半秒的段算短。
  const min = MIN_CUT_SECONDS * 10
  const total = duration * 10
  let from = 0
  return cutTimes({ cuts, duration }).map(({ cut, to }, i) => {
    const left = cuts.length - i - 1
    const end = left
      ? Math.min(Math.floor(total) - left * min, Math.max(from + min, Math.round(to * 10)))
      : total
    const seconds = (end - from) / 10
    from = end
    return { ...cut, seconds }
  })
}
