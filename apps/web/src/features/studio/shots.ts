import { detachShot, writeStoryboardShots } from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import {
  addResults,
  adoptResultManually,
  connect,
  createElement,
  currentResult,
  deleteElements,
  findFreeSpot,
  type NewElement,
  reorderSequenceInstances,
  sequenceInstancesOf,
  setParams,
  SYSTEM_ORIGIN,
} from '@plein/doc'
import { designOf, designShot, newDialogueId, newShotId, Shot, STORYBOARD_TYPE } from '@plein/nodes'
import type { Asset } from '@plein/protocol'
import { api } from '../../api/client'
import { adaptToModel, selectedModel } from '../../canvas/modelParams'
import { aspectKey, findNode, nodeElement, placeElement } from '../../canvas/nodes'
import { undoNotice } from '../../canvas/undoNotice'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { expandedNodes, shotsOf, type ShotSource, syncExpanded } from '../storyboard/model'
import { ensureExpanded, runAndAdopt, runById } from './actions'
import { byBoard } from './film'
import { patchShot, REVISION_KEY, sequencesOf, type StudioShot, takesOf } from './model'
import { refitSize } from './settings'
import { type Stage, useStudio } from './store'

/** 镜头的增删、换位、换图。每个动作都是一步撤销。 */

const step = (engine: Engine, run: () => void) => {
  engine.doc.undo.stopCapturing()
  engine.doc.ydoc.transact(run, engine.doc.origin)
  engine.doc.flush()
  engine.doc.undo.stopCapturing()
}

const numbered = (shots: Shot[]) => shots.map((shot, i) => ({ ...shot, no: i + 1 }))

/** 在某一镜后面加一镜；不给位置时加在最后。没有分镜表就在后台建一份。 */
export function addShot(engine: Engine, after?: StudioShot, copy = false) {
  if (engine.doc.readOnly) return
  let boardId =
    after?.boardId ??
    [...engine.doc.elements()].filter((el) => el.nodeType === STORYBOARD_TYPE).at(-1)?.id
  if (!boardId) {
    const info = findNode(useCatalog.getState().catalog, STORYBOARD_TYPE)
    if (!info) return
    boardId = placeElement(engine, nodeElement(info), { x: 0, y: 0 })
    engine.selection.clear()
  }
  if (!boardId) return
  const id = newShotId()
  const blank = Shot.parse({ id, no: 1, edited: true })
  const params = engine.doc.get(boardId)?.params
  const shot: Shot =
    copy && after
      ? {
          ...after.shot,
          id,
          edited: true,
          dialogue: after.shot.dialogue.map((line) => ({ ...line, id: newDialogueId() })),
        }
      : designShot(
          { ...blank, ...(after ? { duration: Math.round(after.shot.duration) || 5 } : {}) },
          designOf(params?.creativeDefaults),
          typeof params?.defaultDuration === 'number' ? params.defaultDuration : undefined,
        )
  const shots = shotsOf(engine.doc.get(boardId))
  const at = after ? shots.findIndex((item) => item.id === after.shot.id) + 1 : shots.length
  step(engine, () =>
    writeStoryboardShots(
      engine.doc,
      boardId,
      numbered([...shots.slice(0, at), shot, ...shots.slice(at)]),
    ),
  )
  // 空白的一镜直接打开来写
  useStudio.setState({
    shot: `${boardId}/${id}`,
    ...(copy ? {} : { wide: false, details: true }),
  })
}

export function removeShots(engine: Engine, targets: readonly StudioShot[]) {
  const first = targets[0]
  if (engine.doc.readOnly || !first) return
  const { doc } = engine
  let next: string | null = null
  const remove = () => {
    for (const boardId of new Set(targets.map((target) => target.boardId))) {
      const gone = new Set(targets.flatMap((t) => (t.boardId === boardId ? [t.shot.id] : [])))
      const shots = shotsOf(doc.get(boardId))
      const rest = shots.filter((shot) => !gone.has(shot.id))
      for (const id of gone) detachShot(doc, boardId, id)
      writeStoryboardShots(doc, boardId, numbered(rest))
      if (boardId !== first.boardId) continue
      const at = shots.findIndex((shot) => shot.id === first.shot.id)
      const near = rest[Math.min(at, rest.length - 1)]
      next = near ? `${boardId}/${near.id}` : null
    }
  }
  const undo = undoNotice(
    engine,
    () => step(engine, remove),
    () => useStudio.getState().selectShot(first.key),
  )
  useStudio.getState().selectShot(next)
  useCanvas
    .getState()
    .notify(
      targets.length > 1 ? `已删除 ${targets.length} 个镜头` : `已删除镜头 ${first.index}`,
      undo,
    )
}

type ShotPatch = Partial<
  Pick<
    Shot,
    | 'shotSize'
    | 'duration'
    | 'cameraMotion'
    | 'cameraAngle'
    | 'camera'
    | 'lighting'
    | 'palette'
    | 'emotion'
    | 'directionImages'
    | 'creative'
  >
>

/** 多选同时更新。需要保留各镜头其他设置时，基于当前镜头逐一生成补丁。 */
export function updateShots(
  engine: Engine,
  targets: readonly StudioShot[],
  patch: ShotPatch | ((shot: Shot) => ShotPatch),
) {
  if (engine.doc.readOnly) return
  step(engine, () => {
    for (const { boardId, shotIds } of byBoard(targets)) {
      const picked = new Set(shotIds)
      writeStoryboardShots(
        engine.doc,
        boardId,
        shotsOf(engine.doc.get(boardId)).map((shot) =>
          picked.has(shot.id)
            ? patchShot(shot, typeof patch === 'function' ? patch(shot) : patch)
            : shot,
        ),
      )
      syncExpanded(engine, boardId, shotIds, 'unmodified')
    }
  })
}

/** 改几镜的生成参数；画幅同时改画面和视频，免得竖图配上横片。 */
export function setShotParams(
  engine: Engine,
  targets: readonly Pick<StudioShot, 'boardId' | 'shot'>[],
  stage: 'image' | 'video',
  value: Record<string, unknown>,
) {
  const catalog = useCatalog.getState().catalog
  const info = findNode(catalog, stage === 'image' ? 'plein/image' : 'plein/video')
  if (!info || engine.doc.readOnly) return
  const aspect = aspectKey(info)
  const boards = [...new Set(targets.map((target) => target.boardId))]
  for (const id of boards) ensureExpanded(engine, id)
  const nodes = boards.flatMap((boardId) => {
    const picked = new Set(targets.flatMap((t) => (t.boardId === boardId ? [t.shot.id] : [])))
    return [...expandedNodes(engine, boardId)].flatMap(([id, list]) => (picked.has(id) ? list : []))
  })
  step(engine, () => {
    for (const el of nodes) {
      const source = el.params?.source as ShotSource | undefined
      const role = source?.role
      if (source?.detached || (role !== 'image' && role !== 'video')) continue
      const target = findNode(catalog, el.nodeType)
      if (!target) continue
      const targetAspect = aspectKey(target)
      // 画面、视频共用画幅，其余参数只能写入所选阶段。
      let change = value
      if (role !== stage) {
        if (!targetAspect || !aspect || !Object.hasOwn(value, aspect)) continue
        change = { [targetAspect]: value[aspect] }
      }
      const next = { ...target.defaults, ...el.params, ...change }
      const model = selectedModel(catalog, target, next)?.info
      if (role !== stage && !model) {
        // 另一阶段暂时不可用时，不能假定它不支持原有分辨率。
        setParams(engine.doc, el.id, change)
        continue
      }
      const { patch } = adaptToModel(target, next, model, 0)
      const ratio = String(patch[targetAspect ?? ''] ?? next[targetAspect ?? ''] ?? '')
      const { options } = refitSize(next, model, ratio)
      setParams(engine.doc, el.id, {
        ...change,
        ...patch,
        ...(role === 'image' && options !== next.options ? { options } : {}),
      })
    }
  })
}

/** 把几镜一起放进第 gap 条缝（0 是最前面）之后的顺序；和原来一样时返回 null */
export function orderAt<T extends { id: string }>(
  shots: readonly T[],
  ids: ReadonlySet<string>,
  gap: number,
) {
  const rest = (list: readonly T[]) => list.filter((shot) => !ids.has(shot.id))
  const next = [
    ...rest(shots.slice(0, gap)),
    ...shots.filter((shot) => ids.has(shot.id)),
    ...rest(shots.slice(gap)),
  ]
  return next.every((shot, i) => shot === shots[i]) ? null : next
}

/** 同一份分镜里的几镜一起挪到第 gap 条缝；剪辑里已有的片段一起换位。 */
export function moveShots(engine: Engine, targets: readonly StudioShot[], gap: number) {
  const { doc } = engine
  const boardId = targets[0]?.boardId
  if (!boardId || doc.readOnly) return
  const shots = shotsOf(doc.get(boardId))
  if (gap < 0 || gap > shots.length) return
  const next = orderAt(shots, new Set(targets.map((target) => target.shot.id)), gap)
  if (!next) return
  step(engine, () => {
    writeStoryboardShots(doc, boardId, numbered(next))
    const order = new Map(next.map((shot, i) => [shot.id, i]))
    for (const sequence of sequencesOf(engine)) {
      const rows = sequenceInstancesOf(sequence)
      const rank = (row: (typeof rows)[number]) => {
        if (row.segment) {
          const scope = row.narrative
          return scope &&
            !scope.historical &&
            scope.canvasId === useCanvas.getState().canvasId &&
            scope.boardId === boardId
            ? order.get(scope.shotId)
            : undefined
        }
        const source = doc.get(row.source)?.params?.source as ShotSource | undefined
        return source?.storyboard === boardId ? order.get(source.shot) : undefined
      }
      // 只在这份分镜占着的位置之间换，别的片段不动
      const mine = rows.filter((row) => rank(row) !== undefined)
      const sorted = [...mine].sort((a, b) => rank(a)! - rank(b)!)
      let i = 0
      reorderSequenceInstances(
        doc,
        sequence.id,
        rows.map((row) => (mine.includes(row) ? sorted[i++]! : row).clipInstanceId),
      )
    }
  })
}

/** 用自己的图片或视频当这一镜：进版本列表，和生成的一样可以来回换。 */
export async function uploadShotMedia(
  engine: Engine,
  target: StudioShot,
  stage: Stage,
  file: File,
) {
  addShotTake(engine, target, stage, await api.upload(file))
}

export function addShotTake(
  engine: Engine,
  target: StudioShot,
  stage: Stage,
  asset: Pick<Asset, 'id' | 'mime'>,
) {
  const canvas = useCanvas.getState()
  if (canvas.engine !== engine || !canvas.canvasId || engine.doc.readOnly) return
  ensureExpanded(engine, target.boardId)
  const node = [...engine.doc.elements()].find((el) => {
    const source = el.params?.source as ShotSource | undefined
    return (
      source?.role === stage &&
      !source.detached &&
      source.storyboard === target.boardId &&
      source.shot === target.shot.id
    )
  })
  if (!node) throw new Error('无法添加到镜头，请稍后重试')
  // 同一份素材已经是这一镜的版本时直接采用
  const same = takesOf(node, stage).find((take) => take.value.assetId === asset.id)
  if (same) {
    adoptResultManually(engine.doc, node.id, same.id)
    engine.doc.flush()
    return
  }
  const id = `upload_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  addResults(
    engine.doc,
    node.id,
    [
      {
        id,
        port: stage === 'image' ? 'images' : 'video',
        runId: id,
        at: Date.now(),
        value: { type: stage, assetId: asset.id, mime: asset.mime },
      },
    ],
    { canvasId: canvas.canvasId },
  )
  adoptResultManually(engine.doc, node.id, id)
  engine.doc.flush()
}

/** 只改一处时的完整指令 */
export const localRevision = (request: string) =>
  `在参考图上修改：${request.trim()}。只改这一处，构图、人物长相、画风和其余内容都保持不变。`

/** 按完整指令改眼前这张图；结果作为新的一版收进这一镜。 */
export async function reviseShotImage(
  engine: Engine,
  target: StudioShot,
  prompt: string,
  lighting?: string[],
) {
  const { doc } = engine
  const image = target.image && doc.get(target.image.id)
  const info = findNode(useCatalog.getState().catalog, 'plein/image')
  const rect = image && doc.worldRect(image.id)
  if (!image || !info || !rect || doc.readOnly || !currentResult(image)) return false
  const base = nodeElement(info)
  const params = {
    ...base.params,
    ...Object.fromEntries(
      ['model', 'aspectRatio', 'resolution', 'options'].flatMap((key) =>
        image.params?.[key] === undefined ? [] : [[key, image.params[key]]],
      ),
    ),
    count: 1,
    prompt,
    ...(lighting?.length ? { planImages: { lighting } } : {}),
    [REVISION_KEY]: image.id,
  }
  let id = ''
  doc.ydoc.transact(() => {
    if (target.revision) deleteElements(doc, [target.revision.id])
    const spot = findFreeSpot(doc, { x: rect.x, y: rect.y + rect.h + 40, w: base.w, h: base.h })
    id = createElement(doc, {
      ...base,
      name: `修改 · ${image.name ?? '画面'}`,
      x: spot.x,
      y: spot.y,
      params,
    } as NewElement)
    connect(doc, [image.id, 'images'], [id, 'references'])
  }, SYSTEM_ORIGIN)
  doc.flush()
  const started = await runById(engine, id)
  if (!started && doc.has(id)) {
    doc.ydoc.transact(() => deleteElements(doc, [id]), SYSTEM_ORIGIN)
    doc.flush()
  }
  return started
}

/** 改图完成后把结果搬进镜头的版本列表，临时节点随即删掉。刷新页面后也能接着收。 */
export function watchRevisions(engine: Engine) {
  const { doc } = engine
  const collect = () => {
    if (doc.readOnly) return
    for (const el of [...doc.elements()]) {
      const target = el.params?.[REVISION_KEY]
      if (typeof target !== 'string') continue
      const image = doc.get(target)
      const result = currentResult(el)
      if (image && el.run?.status !== 'canceled' && !(result && el.run?.status === 'succeeded'))
        continue
      if (image && result && !image.results?.some((item) => item.id === result.id)) {
        addResults(doc, target, [{ ...result, port: 'images' }])
        adoptResultManually(doc, target, result.id)
      }
      doc.ydoc.transact(() => deleteElements(doc, [el.id]), SYSTEM_ORIGIN)
      doc.flush()
    }
  }
  // 文档回调里不直接写文档，放到下一个任务
  let queued = false
  const schedule = () => {
    if (queued) return
    queued = true
    setTimeout(() => {
      queued = false
      if (useCanvas.getState().engine === engine) collect()
    })
  }
  schedule()
  return doc.subscribe(schedule)
}

/** 重配时与主体图使用同样的运行与采用校验。 */
export const redoVoice = runAndAdopt
