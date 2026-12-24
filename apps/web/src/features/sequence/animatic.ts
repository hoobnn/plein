import {
  activeShotNodes,
  expandedNodes,
  linkedShotSequences,
  shotsOf,
  type ShotSource,
} from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import { currentResult, setParam, type PleinDoc } from '@plein/doc'
import {
  ANIMATIC_TYPE,
  animaticNode,
  matchLines,
  storyboardNode,
  type AnimaticShot,
} from '@plein/nodes'

/** 只读取已采用产物。草稿没有生成器连线，打开与导出均不调度上游。 */
export function snapshotAnimatic(
  doc: PleinDoc,
  boardId: string,
  previous: AnimaticShot[] = [],
): AnimaticShot[] {
  const source = storyboardNode.params.shape.shots.safeParse(doc.get(boardId)?.params?.shots)
  if (!source.success) {
    const index = source.error.issues[0]?.path[0]
    throw new Error(
      typeof index === 'number'
        ? `来源分镜第 ${index + 1} 镜参数无效，请先修正分镜`
        : '来源分镜的镜头列表格式无效，请先修正分镜',
    )
  }
  const ids = new Set<string>()
  for (const [index, shot] of source.data.entries()) {
    if (!shot.id.trim()) throw new Error(`来源分镜第 ${index + 1} 镜缺少有效镜头标识，请先修正分镜`)
    if (ids.has(shot.id)) throw new Error('来源分镜的镜头标识重复，请先修正分镜')
    ids.add(shot.id)
  }
  const groups = expandedNodes(doc, boardId)
  // 样片是独立剪辑，刷新素材不能覆盖人工排序；新镜头按分镜顺序追加。
  const order = new Map(previous.map((shot, index) => [shot.shotId, index]))
  const shots = source.data.sort(
    (a, b) => (order.get(a.id) ?? previous.length) - (order.get(b.id) ?? previous.length),
  )
  const snapshot = shots.map((shot) => {
    const nodes = activeShotNodes(shot, groups.get(shot.id) ?? [])
    const image = nodes.find((n) => (n.params?.source as ShotSource)?.role === 'image')
    const imageValue = image && currentResult(image)?.value
    const speech = nodes.filter((n) => (n.params?.source as ShotSource)?.role === 'speech')
    const lines = matchLines(
      speech.map((n, i) => {
        const source = n.params?.source as ShotSource
        return {
          id: n.id,
          dialogueId: source.dialogueId,
          line: source.line ?? i,
          text: String(source.plan?.params.text ?? n.params?.text ?? ''),
        }
      }),
      shot.dialogue,
    )
    speech.sort((a, b) => {
      return (lines.get(a.id) ?? 0) - (lines.get(b.id) ?? 0)
    })
    const old = previous.find((p) => p.shotId === shot.id)
    return {
      shotId: shot.id,
      imageSource: image?.id,
      imageAssetId: imageValue?.type === 'image' ? imageValue.assetId : undefined,
      duration: old?.duration ?? shot.duration,
      lineDelay: old?.lineDelay ?? 0,
      lineGap: old?.lineGap ?? 0.2,
      subtitle: old?.subtitle,
      dialogue: speech.flatMap((n) => {
        const value = currentResult(n)?.value
        return value?.type === 'audio'
          ? [
              {
                source: n.id,
                assetId: value.assetId,
                caption: value.caption ?? String(n.params?.text ?? ''),
              },
            ]
          : []
      }),
    }
  })
  const checked = animaticNode.params.shape.shots.safeParse(snapshot)
  if (!checked.success) {
    const path = checked.error.issues[0]?.path ?? []
    const index = typeof path[0] === 'number' ? path[0] + 1 : 1
    const field = path[1]
    throw new Error(
      field === 'imageAssetId'
        ? `第 ${index} 镜已采用的分镜图数据无效，请重新选择有效结果`
        : field === 'dialogue'
          ? `第 ${index} 镜已采用的配音数据无效，请重新选择有效结果`
          : `第 ${index} 镜样片参数无效，请先修正剪辑参数`,
    )
  }
  return checked.data
}

export function refreshAnimatic(engine: Engine, id: string): string | null {
  const el = engine.doc.get(id)
  if (el?.nodeType !== ANIMATIC_TYPE) return '样片来源已变化，本次更新未执行'
  if (engine.doc.readOnly) return '画布已变为只读，本次更新未执行'
  const parsed = animaticNode.params.safeParse(el.params)
  if (!parsed.success) return '样片参数已变化，本次更新未执行；请重新打开样片修复参数'
  const params = parsed.data
  if (engine.doc.get(params.boardId)?.nodeType !== 'plein/storyboard')
    return '来源分镜已删除或不再是分镜，本次更新未执行；已有样片与节奏已保留'
  let shots: AnimaticShot[]
  try {
    shots = snapshotAnimatic(engine.doc, params.boardId, params.shots)
  } catch (error) {
    return `${error instanceof Error ? error.message : '素材读取失败'}；本次更新未执行，已有样片与节奏已保留`
  }
  engine.doc.undo.stopCapturing()
  setParam(engine.doc, id, 'shots', shots)
  engine.doc.undo.stopCapturing()
  engine.doc.flush()
  return null
}

/** 仅把当前镜头的有效视频、配音和音效连线算作成片关联；多个版本由用户选择。 */
export function relatedSequences(engine: Engine, id: string) {
  const el = engine.doc.get(id)
  if (el?.nodeType !== ANIMATIC_TYPE) return []
  const params = animaticNode.params.parse(el.params)
  const boardId = params.boardId
  const board = engine.doc.get(boardId)
  const groups = expandedNodes(engine.doc, boardId)
  const savedShots = new Set(params.shots.map((shot) => shot.shotId))
  const active =
    board?.nodeType === 'plein/storyboard'
      ? shotsOf(board).flatMap((shot) => activeShotNodes(shot, groups.get(shot.id) ?? []))
      : [...groups.values()].flat().filter((node) => {
          const source = node.params?.source as ShotSource
          return !source.detached && savedShots.has(source.shot)
        })
  return linkedShotSequences(engine.doc, active)
}
