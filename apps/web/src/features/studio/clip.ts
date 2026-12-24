import type { Engine } from '@plein/canvas-core'
import {
  type CanvasElement,
  connect,
  createElement,
  currentResult,
  deleteElements,
  elementPorts,
  inputEdges,
  type NewElement,
  removeEdges,
  setParams,
} from '@plein/doc'
import { layoutShotFrame } from '@plein/capabilities'
import { REFERENCE_USES, type ReferenceUse, type VideoMode } from '@plein/nodes'
import type { Asset, MediaLibraryItem } from '@plein/protocol'
import { api } from '../../api/client'
import { elementFor } from '../../canvas/import'
import { selectedModel } from '../../canvas/modelParams'
import { findNode, nodeElement } from '../../canvas/nodes'
import { useCatalog } from '../../stores/catalog'
import { ensureExpanded, runById } from './actions'
import {
  failureText,
  isBusy,
  shotSubjects,
  type StudioShot,
  studioBoards,
  SUBJECT_KINDS,
  subjectReferences,
  updateShot,
} from './model'
import { inheritedSettings } from './settings'

/** 视频用哪些素材生成：只用本镜画面、首尾两张画面，或多份参考素材。 */

export type ClipMode = Extract<VideoMode, 'image' | 'frames' | 'reference'>

/** 由这里放进镜头框的尾帧和参考素材；换掉或停用时一并删除，文件仍在素材里 */
const CLIP_INPUT = 'studioClipInput'
const PORTS = ['images', 'videos', 'audios'] as const
const MEDIA_NAME = { image: '图片', video: '视频', audio: '音频' } as const
const MEDIA_PORT = { image: 'images', video: 'videos', audio: 'audios' } as const

export interface ClipInput {
  elementId: string
  /** 同一个来源可能有几个输出，按连线区分 */
  edgeId: string
  kind: 'image' | 'video' | 'audio'
  assetId?: string
  label: string
  /** 同类素材里的编号，与最终提示词一致 */
  index: number
  /** 参考什么；没选时由模型自行判断 */
  use?: ReferenceUse
  busy: boolean
  failure?: string
}

export const clipMode = (shot: StudioShot): VideoMode =>
  (shot.video?.params?.mode as VideoMode | undefined) ?? 'image'

/** 所选视频模型支持的生成方式和参考素材数量 */
export function clipLimits(shot: StudioShot) {
  const catalog = useCatalog.getState().catalog
  const info = findNode(catalog, 'plein/video')
  const params = { ...info?.defaults, ...shot.video?.params }
  return (info && selectedModel(catalog, info, params)?.info.limits) || undefined
}

const allShots = (engine: Engine) =>
  studioBoards(engine, useCatalog.getState().catalog).flatMap((board) => board.shots)

export function neighbor(engine: Engine, shot: StudioShot, delta: 1 | -1) {
  const shots = allShots(engine)
  return shots[shots.findIndex((item) => item.key === shot.key) + delta]
}

/** 不靠本镜画面也能生成视频：全能参考里移除了本镜画面，并有其他图片或视频 */
export const skipsPicture = (engine: Engine, shot: StudioShot) => {
  if (clipMode(shot) !== 'reference') return false
  const inputs = clipReferences(engine, shot)
  return (
    !inputs.some((input) => input.elementId === shot.image?.id) &&
    inputs.some((input) => input.kind !== 'audio')
  )
}

/** 本镜画面以外、连进视频的素材 */
export const clipInputs = (engine: Engine, shot: StudioShot) =>
  clipReferences(engine, shot).filter((input) => input.elementId !== shot.image?.id)

/** 连进视频的全部素材 */
export function clipReferences(engine: Engine, shot: StudioShot): ClipInput[] {
  const { doc } = engine
  if (!shot.video) return []
  const owners = new Map(allShots(engine).map((item) => [item.image?.id, item]))
  const uses = (shot.video.params?.referenceUses ?? {}) as Record<string, ReferenceUse | undefined>
  const count = { image: 0, video: 0, audio: 0 }
  return PORTS.flatMap((port) => inputEdges(doc, shot.video!.id, port)).flatMap((edge) => {
    const el = doc.get(edge.from[0])
    if (!el) return []
    const kind = edge.to[1] === 'videos' ? 'video' : edge.to[1] === 'audios' ? 'audio' : 'image'
    const value = el.kind === 'node' ? currentResult(el, edge.from[1])?.value : undefined
    const owner = owners.get(el.id)
    return [
      {
        elementId: el.id,
        edgeId: edge.id,
        kind,
        index: ++count[kind],
        use: uses[el.id],
        assetId: el.assetId ?? (value && 'assetId' in value ? value.assetId : undefined),
        label: !owner
          ? el.name?.trim() || '参考素材'
          : el.id === shot.image?.id
            ? '本镜画面'
            : `镜头 ${owner.index} 画面`,
        busy: isBusy(el),
        failure: failureText(el),
      } satisfies ClipInput,
    ]
  })
}

const step = (engine: Engine, run: () => void) => {
  engine.doc.undo.stopCapturing()
  engine.doc.ydoc.transact(run, engine.doc.origin)
  engine.doc.flush()
  engine.doc.undo.stopCapturing()
}

/** 断开这些素材；由这里放进来、没有别处使用的一起删掉 */
function drop(engine: Engine, inputs: readonly ClipInput[]) {
  const { doc } = engine
  removeEdges(
    doc,
    inputs.map((input) => input.edgeId),
  )
  const used = new Set([...doc.edges()].map((edge) => edge.from[0]))
  deleteElements(
    doc,
    inputs.flatMap(({ elementId }) =>
      doc.get(elementId)?.params?.[CLIP_INPUT] && !used.has(elementId) ? [elementId] : [],
    ),
  )
}

/** 镜头的视频节点；还没有时先在后台建好 */
function prepared(engine: Engine, shot: StudioShot) {
  ensureExpanded(engine, shot.boardId)
  const now = allShots(engine).find((item) => item.key === shot.key)
  return now?.video && now.image ? { shot: now, video: now.video, image: now.image } : undefined
}

function place(engine: Engine, video: CanvasElement, input: Omit<NewElement, 'x' | 'y'>) {
  const { doc } = engine
  const id = createElement(doc, {
    ...input,
    parentId: video.parentId,
    x: video.x,
    y: video.y,
    params: { ...input.params, [CLIP_INPUT]: true },
  } as NewElement)
  return id
}

const tidyFrame = (engine: Engine, video: CanvasElement) => {
  if (video.parentId) layoutShotFrame(engine.doc, video.parentId)
}

export function setClipMode(engine: Engine, shot: StudioShot, mode: ClipMode) {
  if (engine.doc.readOnly) return
  const target = prepared(engine, shot)
  if (!target || clipMode(target.shot) === mode) return
  step(engine, () => {
    // 尾帧可以继续作为参考素材；其余切换从头选
    if (mode !== 'reference') drop(engine, clipInputs(engine, target.shot))
    withPicture(engine, target)
    setParams(engine.doc, target.video.id, { mode })
    if (mode === 'reference') {
      setUse(engine, target.video.id, target.image.id, 'composition')
      // 出场主体自动作为参考，不用再逐个添加
      for (const { id } of shotSubjects(engine, target.shot.shot))
        if (id) addSubject(engine, target.shot, target.video, id)
    }
    tidyFrame(engine, target.video)
  })
}

/** 首帧和首尾帧都从本镜画面开始；在全能参考里移除过的要接回来 */
function withPicture(
  engine: Engine,
  { video, image }: { video: CanvasElement; image: CanvasElement },
) {
  const linked = inputEdges(engine.doc, video.id, 'images').some(
    (edge) => edge.from[0] === image.id,
  )
  if (!linked) connect(engine.doc, [image.id, 'images'], [video.id, 'images'])
}

function setUse(engine: Engine, videoId: string, elementId: string, use?: ReferenceUse) {
  const { [elementId]: _, ...rest } = (engine.doc.get(videoId)?.params?.referenceUses ??
    {}) as Record<string, string>
  setParams(engine.doc, videoId, { referenceUses: use ? { ...rest, [elementId]: use } : rest })
}

/** 主体的首选图；数量到上限或已经在参考里时不加 */
function addSubject(engine: Engine, shot: StudioShot, video: CanvasElement, subjectId: string) {
  const card = engine.doc.get(subjectId)
  const main = card && subjectReferences(engine, card)[0]
  const images = inputEdges(engine.doc, video.id, 'images')
  if (!main || images.some((edge) => edge.from[0] === main.sourceId)) return
  if (images.length >= (clipLimits(shot)?.references?.max ?? Infinity)) return
  attach(engine, main.sourceId, video, 'image')
  const kind = SUBJECT_KINDS.find((item) => item.type === card.nodeType)?.kind
  if (kind && kind in REFERENCE_USES.image)
    setUse(engine, video.id, main.sourceId, kind as ReferenceUse)
}

export function setClipUse(engine: Engine, shot: StudioShot, input: ClipInput, use?: ReferenceUse) {
  if (engine.doc.readOnly || !shot.video) return
  step(engine, () => setUse(engine, shot.video!.id, input.elementId, use))
}

export type EndFrame = { next: true } | { asset: Asset } | { prompt: string }

/** 设定尾帧：下一镜的画面、现有图片，或按描述生成一张。 */
export async function setEndFrame(engine: Engine, shot: StudioShot, end: EndFrame) {
  const { doc } = engine
  if (doc.readOnly) return
  const target = prepared(engine, shot)
  if (!target) return
  const { video, image } = target
  let run: string | undefined
  if ('next' in end) {
    const next = neighbor(engine, target.shot, 1)
    if (!next) return
    ensureExpanded(engine, next.boardId)
  }
  const next = 'next' in end ? neighbor(engine, target.shot, 1)?.image : undefined
  const info = findNode(useCatalog.getState().catalog, 'plein/image')
  const endName = `镜头 ${target.shot.index} · 尾帧`
  step(engine, () => {
    drop(engine, clipInputs(engine, target.shot))
    withPicture(engine, target)
    setParams(doc, video.id, { mode: 'frames' })
    if (next) connect(doc, [next.id, 'images'], [video.id, 'images'])
    else if ('asset' in end) {
      const input = elementFor(end.asset)
      if (input) attach(engine, place(engine, video, { ...input, name: endName }), video, 'image')
    } else if ('prompt' in end && info) {
      const base = nodeElement(info)
      run = place(engine, video, {
        ...base,
        w: image.w,
        h: image.h,
        name: endName,
        params: {
          ...base.params,
          ...inheritedSettings(engine, 'image', new Set()),
          ...(image.params?.aspectRatio ? { aspectRatio: image.params.aspectRatio } : {}),
          model: image.params?.model ?? base.params?.model,
          count: 1,
          prompt: `参考图是一段镜头的第一帧，画出这段镜头结束时的画面：${end.prompt.trim()}。角色外观、场景、光线和画风与参考图一致。`,
        },
      })
      connect(doc, [image.id, 'images'], [run, 'references'])
      connect(doc, [run, 'images'], [video.id, 'images'])
    }
    tidyFrame(engine, video)
  })
  if (run) await runById(engine, run)
}

function attach(engine: Engine, id: string, video: CanvasElement, kind: keyof typeof MEDIA_PORT) {
  const el = engine.doc.get(id)
  const port = el && elementPorts(el)?.outputs.find((item) => item.type === kind)
  if (port) connect(engine.doc, [id, port.id], [video.id, MEDIA_PORT[kind]])
}

/** 添加参考素材；主体参考图直接沿用主体上的那一张，本镜画面移除后可以加回。 */
export function addClipReferences(
  engine: Engine,
  shot: StudioShot,
  source: { assets: readonly Asset[] } | { subjectId: string } | { picture: true },
) {
  const { doc } = engine
  const target = doc.readOnly ? undefined : prepared(engine, shot)
  if (!target) return
  const { video } = target
  step(engine, () => {
    if ('picture' in source) {
      withPicture(engine, target)
      setUse(engine, video.id, target.image.id, 'composition')
    } else if ('subjectId' in source) addSubject(engine, target.shot, video, source.subjectId)
    else
      for (const asset of source.assets) {
        const input = elementFor(asset)
        const name = (asset as Partial<MediaLibraryItem>).title || asset.name
        if (!input || !(asset.kind in MEDIA_PORT)) continue
        const id = place(engine, video, { ...input, name })
        attach(engine, id, video, asset.kind as keyof typeof MEDIA_PORT)
        if (asset.kind === 'video') setUse(engine, video.id, id, 'effect')
      }
    tidyFrame(engine, video)
  })
}

export function removeClipInput(engine: Engine, shot: StudioShot, input: ClipInput) {
  if (engine.doc.readOnly) return
  step(engine, () => {
    drop(engine, [input])
    // 后面的素材编号前移，动态描述里写的 @图片N 跟着改
    const renumber = (text: string) =>
      text.replace(/@(图片|视频|音频)(\d+)/g, (token, name: string, at: string) => {
        const index = Number(at)
        if (name !== MEDIA_NAME[input.kind] || index < input.index) return token
        return index === input.index ? input.label : `@${name}${index - 1}`
      })
    const { motionPrompt, cuts } = shot.shot
    const patch = {
      motionPrompt: renumber(motionPrompt),
      ...(cuts ? { cuts: cuts.map((cut) => ({ ...cut, text: renumber(cut.text) })) } : {}),
    }
    if (
      patch.motionPrompt !== motionPrompt ||
      patch.cuts?.some((cut, i) => cut.text !== cuts![i]!.text)
    )
      updateShot(engine, shot.boardId, shot.shot.id, patch)
    if (shot.video) tidyFrame(engine, shot.video)
  })
}

/** 几个镜头连续衔接：每一镜的尾帧用下一镜的画面；最后一镜没有下一镜，保持不变。 */
export async function chainShots(engine: Engine, shots: readonly StudioShot[]) {
  for (const shot of shots)
    if (neighbor(engine, shot, 1)) await setEndFrame(engine, shot, { next: true })
}

/** 上一镜视频的最后一帧 */
export async function previousEnding(
  engine: Engine,
  shot: StudioShot,
): Promise<string | undefined> {
  const before = neighbor(engine, shot, -1)
  if (!before?.video || !before.videoId) return undefined
  const own = currentResult(before.video, 'lastFrame')?.value
  if (own?.type === 'image') return own.assetId
  const { assets } = await api.mediaDerive({
    op: 'frame',
    assetId: before.videoId,
    at: 0,
    last: true,
    name: `镜头 ${before.index} · 尾帧`,
  })
  return assets[0]?.id
}
