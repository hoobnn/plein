import type { Engine } from '@plein/canvas-core'
import { adoptResultManually } from '@plein/doc'
import { generateShots } from './actions'
import { shotResult, type StudioShot, takesOf, updateShot } from './model'
import { markSeen, newestOf, pendingStage, useReview } from './review'
import { localRevision, reviseShotImage } from './shots'
import type { Stage } from './store'

/** 审稿只有两个动作：就用这版，或者重做（可以带一句话说哪里要改）。 */

/** 定下这几镜；不指定版本时用最新的一版。 */
export function acceptShots(
  engine: Engine,
  shots: readonly StudioShot[],
  stage: Stage,
  take?: string,
) {
  if (engine.doc.readOnly) return
  const { seen } = useReview.getState()
  for (const shot of shots) {
    // 已经定过的保持原来选的那一版
    if (!take && pendingStage(shot, seen) !== stage) continue
    const node = shot[stage]
    const id = take ?? newestOf(shot, stage)?.id
    if (node && id && shotResult(node, stage)?.id !== id)
      adoptResultManually(engine.doc, node.id, id)
  }
  markSeen(shots, stage)
}

/** 重做一镜；真的开始了才算定过，返回是否已经开始。 */
export async function redoShot(
  engine: Engine,
  shot: StudioShot,
  stage: Stage,
  {
    wish = '',
    take,
    instruction,
    lighting,
  }: {
    wish?: string
    take?: string
    /** 换机位、换光这类改动：直接给完整的改图指令 */
    instruction?: string
    lighting?: string[]
  } = {},
) {
  const node = shot[stage]
  const text = instruction ?? wish.trim()
  let ok: boolean
  if (text && stage === 'image' && node && take) {
    // 改的是眼前这张，不是别的版本
    if (shotResult(node, stage)?.id !== take) adoptResultManually(engine.doc, node.id, take)
    ok = await reviseShotImage(engine, shot, instruction ?? localRevision(text), lighting)
  } else {
    if (text) {
      const key = stage === 'image' ? 'imagePrompt' : 'motionPrompt'
      const before = (shot.shot[key] || shot.shot.description).trim()
      updateShot(engine, shot.boardId, shot.shot.id, {
        [key]: before ? `${before}；${text}` : text,
      })
    }
    ok = await generateShots(engine, stage, [{ boardId: shot.boardId, shotIds: [shot.shot.id] }], {
      again: takesOf(node, stage).length > 0,
    })
  }
  if (ok) markSeen([shot], stage)
  return ok
}
