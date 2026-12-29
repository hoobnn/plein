import { findNode } from '../../canvas/nodes'
import { useCatalog } from '../../stores/catalog'
import { useLooks } from './looks'

/** Seedance 会拒绝疑似真人的首帧图，写实画风出的人物也算 */
export const rejectsRealPeople = (model: unknown) => /seedance/i.test(String(model ?? ''))

/** 所选视频模型；没单独选过时是默认视频模型 */
export function useVideoModel(chosen: unknown) {
  const catalog = useCatalog((s) => s.catalog)
  return String(chosen ?? findNode(catalog, 'plein/video')?.defaults.model ?? '')
}

/** 写实画风配上不接受写实人物的视频模型：开始前提醒，不等到生成视频才失败 */
export function LookNotice({ look, videoModel }: { look: string; videoModel: string }) {
  const real =
    useLooks().find((item) => item.value === look.trim())?.group === '实拍' ||
    /真人|实拍/.test(look)
  if (!real || !rejectsRealPeople(videoModel)) return null
  return (
    <p className="text-xs text-ink-muted" role="note">
      Seedance 可能拒绝含写实人物的画面。有人物出场时，建议选择动画类画风，或更换视频模型。
    </p>
  )
}
