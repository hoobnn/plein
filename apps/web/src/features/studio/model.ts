import { boardReadingOrder, resolveShotAsset, shotAssetBinding } from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import {
  type CanvasElement,
  currentResult,
  isRejectedResult,
  isScriptDocument,
  type NodeResult,
} from '@plein/doc'
import {
  DIRECTION_KEYS,
  mergeDesign,
  isNarration,
  matchLines,
  mentionName,
  SEQUENCE_TYPE,
  Shot,
  type ShotSubject,
  STORYBOARD_TYPE,
} from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { selectedModel } from '../../canvas/modelParams'
import { describeFailure } from '../../canvas/runStatus'
import { writeStoryboardShots } from '@plein/capabilities'
import { findNode, targetImages } from '../../canvas/nodes'
import { expandedNodes, shotsOf, type ShotSource, syncExpanded } from '../storyboard/model'
import { reviewNodesForShot } from '../storyboard/reviewModel'
import { minimumDuration, resizeCuts } from './cutDuration'
import { introducedInStory, kindByName } from './subjectKind'

/**
 * 工作室视图的只读模型：把画布上的分镜表、镜头节点、设定卡翻译成用户认识的
 * 「镜头」和「主体」。这里不新增任何存储，节点、连线和绑定仍由原有数据层负责。
 */

export type ShotState = 'empty' | 'running' | 'failed' | 'image' | 'video'

/** 一句台词和它的声音 */
export interface StudioVoice {
  /** 在 shot.dialogue 里的位置 */
  line: number
  character: string
  text: string
  node?: CanvasElement
  assetId?: string
  /** 视频自己不会说这句，要另外配音 */
  needed: boolean
}

export interface StudioShot {
  key: string
  boardId: string
  shot: Shot
  /** 全片序号，跨分镜表连续 */
  index: number
  title: string
  image?: CanvasElement
  video?: CanvasElement
  imageId?: string
  videoId?: string
  voices: StudioVoice[]
  /** 正在按一句话修改画面的临时节点 */
  revision?: CanvasElement
  state: ShotState
}

export interface StudioBoard {
  id: string
  name: string
  shots: StudioShot[]
}

export const SUBJECT_KINDS = [
  { type: 'plein/character', kind: 'character', label: '角色', icon: 'character' },
  { type: 'plein/scene', kind: 'scene', label: '场景', icon: 'scene' },
  { type: 'plein/prop', kind: 'prop', label: '道具', icon: 'puzzle' },
  { type: 'plein/style', kind: 'style', label: '画风', icon: 'palette' },
] as const
export type SubjectKind = (typeof SUBJECT_KINDS)[number]['kind']
/** 能一键出参考图的类型 */
export type CastSubjectKind = Exclude<SubjectKind, 'style'>

export interface StudioSubject {
  key: string
  /** 只在剧本或镜头里出现、还没有设定时为空 */
  id?: string
  name: string
  kind: SubjectKind
  description: string
  images: string[]
  shots: number
  running: boolean
  /** 自动归为角色、但名字像物件或地点：建议的类型 */
  likely?: Exclude<CastSubjectKind, 'character'>
}

export const isBusy = (el: CanvasElement | undefined) =>
  el?.run?.status === 'running' || el?.run?.status === 'queued'

/** 失败原因：能归类的用固定说法，其余给平台原话 */
export function failureText(el: CanvasElement | undefined) {
  if (el?.run?.status !== 'failed') return undefined
  const { title, detail, switchModel } = describeFailure(el.run)
  if (switchModel) return `${title}，请更换视频模型或改用动画类画风`
  return el.run.errorCode === 'unknown' ? (detail ?? title) : title
}

export { shotSeconds as seconds } from '../../ui/format'

const TIME_RANGE =
  /\s*\d{1,2}:\d{2}(?::\d{2})?(?:[.:]\d{1,3})?\s*[–—~-]\s*\d{1,2}:\d{2}(?::\d{2})?(?:[.:]\d{1,3})?\s*$/

/** 镜头标题取描述的第一句；时间码不算标题。 */
export function shotTitle(shot: Pick<Shot, 'description'> & Partial<Pick<Shot, 'imagePrompt'>>) {
  const lines = (shot.description.trim() || shot.imagePrompt || '')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .filter(Boolean)
  const first = (lines[0] ?? '').replace(TIME_RANGE, '').trim()
  if (!first) return '暂无描述'
  // 列表和页头只放第一句，太长时再按逗号截断
  const sentence = first.split(/[。！？；!?;]/)[0]!.trim() || first
  if (sentence.length <= 24) return sentence
  const parts = sentence.split(/[，,]/)
  let short = parts[0]!
  for (const part of parts.slice(1)) {
    if (short.length + part.length > 22) break
    short += `，${part}`
  }
  return short
}

// 视频节点可采用同组尾帧。镜头始终读取这一组的视频，不能把尾帧当作主画面。
export function shotResult(el: CanvasElement | undefined, type: 'image' | 'video') {
  return el && currentResult(el, type === 'video' ? 'video' : undefined)
}

const mediaOf = (el: CanvasElement | undefined, type: 'image' | 'video') => {
  const value = shotResult(el, type)?.value
  return value?.type === type ? value.assetId : undefined
}

/** 一个阶段的全部候选，新的在前，判废的不列。 */
export function takesOf(el: CanvasElement | undefined, type: 'image' | 'video') {
  return (el?.results ?? []).filter(
    (result): result is NodeResult & { value: { type: 'image' | 'video'; assetId: string } } =>
      result.value.type === type && !isRejectedResult(el, result.id),
  )
}

function ordered(engine: Engine, elements: CanvasElement[]) {
  const items = elements.map((el) => {
    const rect = engine.doc.worldRect(el.id)
    return { id: el.id, x: rect?.x ?? 0, y: rect?.y ?? 0, el }
  })
  return boardReadingOrder(items).map((item) => item.el)
}

export const scriptsOf = (engine: Engine) =>
  ordered(
    engine,
    [...engine.doc.elements()].filter((el) => isScriptDocument(el)),
  )

export const sequencesOf = (engine: Engine) =>
  ordered(
    engine,
    [...engine.doc.elements()].filter((el) => el.nodeType === SEQUENCE_TYPE),
  )

/** 改图用的临时节点：结果收进镜头后就删掉 */
export const REVISION_KEY = 'studioRevision'

function voicesOf(
  shot: Shot,
  nodes: CanvasElement[],
  video: CanvasElement | undefined,
  catalog: Catalog | null,
) {
  const speech = nodes.filter(
    (el) => (el.params?.source as ShotSource | undefined)?.role === 'speech',
  )
  const lines = matchLines(
    speech.map((el, i) => {
      const source = el.params!.source as ShotSource
      return {
        id: el.id,
        line: source.line ?? i,
        text: String(source.plan?.params.text ?? el.params?.text ?? ''),
        dialogueId: source.dialogueId,
      }
    }),
    shot.dialogue,
  )
  const info = findNode(catalog, 'plein/video')
  const silent =
    !!video &&
    (video.params?.audio === false ||
      (!!info && selectedModel(catalog, info, video.params)?.info.limits?.audio === false))
  return shot.dialogue.flatMap((line, i): StudioVoice[] => {
    if (!line.line.trim()) return []
    const node = speech.find((el) => lines.get(el.id) === i)
    const value = node && currentResult(node)?.value
    return [
      {
        line: i,
        character: line.character.trim(),
        text: line.line.trim(),
        node,
        assetId: value?.type === 'audio' ? value.assetId : undefined,
        needed: silent || isNarration(line.character),
      },
    ]
  })
}

export function studioBoards(engine: Engine, catalog: Catalog | null = null): StudioBoard[] {
  let index = 0
  const revisions = new Map(
    [...engine.doc.elements()].flatMap((el) =>
      typeof el.params?.[REVISION_KEY] === 'string' ? [[el.params[REVISION_KEY], el] as const] : [],
    ),
  )
  return ordered(
    engine,
    [...engine.doc.elements()].filter((el) => el.nodeType === STORYBOARD_TYPE),
  ).map((board) => {
    const groups = expandedNodes(engine, board.id)
    return {
      id: board.id,
      name: board.name?.trim() || '分镜',
      shots: shotsOf(board).map((shot) => {
        const nodes = reviewNodesForShot(shot, groups.get(shot.id) ?? [])
        const byRole = (role: string) =>
          nodes.find((node) => (node.params?.source as ShotSource | undefined)?.role === role)
        const image = byRole('image')
        const video = byRole('video')
        const imageId = mediaOf(image, 'image')
        const videoId = mediaOf(video, 'video')
        const revision = image && revisions.get(image.id)
        const failed = image?.run?.status === 'failed' || video?.run?.status === 'failed'
        return {
          key: `${board.id}/${shot.id}`,
          boardId: board.id,
          shot,
          index: ++index,
          title: shotTitle(shot),
          image,
          video,
          imageId,
          videoId,
          voices: voicesOf(shot, nodes, video, catalog),
          revision,
          state:
            isBusy(image) || isBusy(video) || isBusy(revision)
              ? 'running'
              : failed && !videoId
                ? 'failed'
                : videoId
                  ? 'video'
                  : imageId
                    ? 'image'
                    : 'empty',
        } satisfies StudioShot
      }),
    }
  })
}

/** 拆镜头时一并给出的人物、场景、道具清单 */
function listedSubjects(doc: Engine['doc'], boards: readonly StudioBoard[]) {
  const listed = new Map<string, ShotSubject>()
  for (const board of boards) {
    const rows = doc.get(board.id)?.params?.subjects
    if (!Array.isArray(rows)) continue
    for (const row of rows as ShotSubject[]) if (row?.name) listed.set(row.name.trim(), row)
  }
  return listed
}

/** 全部主体：已有设定的，加上镜头里提到但还没有设定的名字。 */
export function studioSubjects(engine: Engine, boards: readonly StudioBoard[]): StudioSubject[] {
  const { doc } = engine
  const uses = new Map<string, number>()
  const missing = new Map<string, { shots: number; kind: CastSubjectKind }>()
  const listed = listedSubjects(doc, boards)
  const stories = scriptsOf(engine).map((script) => script.text ?? '')
  const speaking = new Set<string>()
  for (const { shot } of boards.flatMap((board) => board.shots)) {
    const speakers = shot.dialogue.map((line) => line.character.trim()).filter(Boolean)
    const names = new Set([...shot.characters.map((name) => name.trim()), ...speakers])
    const seen = new Set<string>()
    for (const name of names) {
      if (!name || isNarration(name)) continue
      const el = resolveShotAsset(doc, name, shot.assetBindings?.[name])
      if (el) {
        if (speakers.includes(name)) speaking.add(el.id)
        if (!seen.has(el.id)) uses.set(el.id, (uses.get(el.id) ?? 0) + 1)
        seen.add(el.id)
        continue
      }
      const entry = missing.get(name) ?? {
        shots: 0,
        // 有清单时按清单分类；清单外的多半是一带而过的物件
        kind:
          listed.get(name)?.kind ??
          (introducedInStory(stories, name)
            ? 'character'
            : (kindByName(name) ?? (listed.size ? 'prop' : 'character'))),
      }
      if (speakers.includes(name)) entry.kind = 'character'
      entry.shots++
      missing.set(name, entry)
    }
  }
  const cards = ordered(
    engine,
    [...doc.elements()].filter((el) => SUBJECT_KINDS.some((kind) => kind.type === el.nodeType)),
  ).map((el): StudioSubject => {
    const info = SUBJECT_KINDS.find((kind) => kind.type === el.nodeType)!
    const sources = [...doc.edges()]
      .filter((edge) => edge.to[0] === el.id && edge.to[1] === 'references')
      .map((edge) => doc.get(edge.from[0]))
    const name = el.name?.trim() ?? ''
    const description = String(el.params?.description ?? '')
    // 早先没有出场清单时，物件也按角色建，并拿剧情叙述当外观；用户写过外观的不再提示
    const auto =
      info.kind === 'character' &&
      !!name &&
      !speaking.has(el.id) &&
      !introducedInStory(stories, name) &&
      (!description.trim() || description.trim() === firstMention(engine, name))
    return {
      key: el.id,
      id: el.id,
      name: name || `未命名${info.label}`,
      kind: info.kind,
      likely: auto ? kindByName(name) : undefined,
      description,
      images: subjectImages(engine, el),
      shots: uses.get(el.id) ?? 0,
      running: sources.some(isBusy),
    }
  })
  return [
    ...cards,
    ...[...missing].map(([name, entry]) => ({
      key: `name:${name}`,
      name,
      kind: entry.kind,
      description: listed.get(name)?.description ?? '',
      images: [],
      shots: entry.shots,
      running: false,
    })),
  ]
}

/** 自动准备参考图的主体：人物，以及出现在两个以上镜头里的场景；道具由用户按需生成 */
export const needsLook = (subject: StudioSubject) =>
  subject.kind === 'character' ? subject.shots > 0 : subject.kind === 'scene' && subject.shots > 1

/** 主体的图片，首选图在前。 */
export function subjectImages(engine: Engine, el: CanvasElement): string[] {
  return [...new Set(subjectReferences(engine, el).map((ref) => ref.assetId))]
}

export function subjectReferences(engine: Engine, el: CanvasElement) {
  return [...engine.doc.edges()]
    .filter((edge) => edge.to[0] === el.id && edge.to[1] === 'references')
    .sort((a, b) => ((a.order ?? '~') < (b.order ?? '~') ? -1 : 1))
    .flatMap((edge) => {
      const source = engine.doc.get(edge.from[0])
      if (source?.kind === 'image' && source.assetId)
        return [{ sourceId: source.id, assetId: source.assetId }]
      const value = source?.kind === 'node' ? currentResult(source, edge.from[1])?.value : undefined
      return value?.type === 'image' && source
        ? [{ sourceId: source.id, assetId: value.assetId }]
        : []
    })
}

/** 镜头里的一个主体引用：能解析到设定卡时带上缩略图。 */
export function shotSubjects(engine: Engine, shot: Shot) {
  return shot.characters.map((name) => {
    const el = resolveShotAsset(engine.doc, name, shot.assetBindings?.[name])
    return {
      name,
      id: el?.id,
      label: (el && mentionName(el)) || name,
      image: el ? (subjectImages(engine, el)[0] ?? targetImages(engine, el)[0]) : undefined,
    }
  })
}

/** 改镜头内容：写回分镜表，并让已展开的节点跟上；用户在画布上手改过的字段不覆盖。 */
export function patchShot(shot: Shot, patch: Partial<Shot>): Shot {
  const next = { ...shot, ...patch, edited: true }
  if (patch.duration !== undefined && next.cuts && next.cuts.length > 1) {
    next.duration = Math.max(minimumDuration(next.cuts), next.duration)
    if (!patch.cuts) next.cuts = resizeCuts(next.cuts, next.duration)
  }
  if (patch.creative) {
    const design = mergeDesign(shot.creative ?? {}, patch.creative)
    if (design) next.creative = design
    else delete next.creative
  }
  // 多选或「应用到全部」只更新当前字段，保留各镜头其他设定的图片。
  const images = { ...shot.directionImages }
  for (const key of DIRECTION_KEYS) {
    const field =
      key === 'body' || key === 'lens' || key === 'focal' || key === 'aperture' ? 'camera' : key
    if (!(field in patch)) continue
    const ids = patch.directionImages?.[key]
    if (ids?.length) images[key] = ids
    else delete images[key]
  }
  if (Object.keys(images).length) next.directionImages = images
  else delete next.directionImages
  // 不把后续读取会过滤掉的镜头写入分镜表。
  return Shot.safeParse(next).success ? next : shot
}

export function updateShot(engine: Engine, boardId: string, shotId: string, patch: Partial<Shot>) {
  const { doc } = engine
  const shots = shotsOf(doc.get(boardId))
  const current = shots.find((shot) => shot.id === shotId)
  if (doc.readOnly || !current) return
  // 说话的人就是出场的人，不用再添加一次
  const speakers = (patch.dialogue ?? [])
    .map((line) => line.character.trim())
    .filter((name) => !isNarration(name))
  if (speakers.length) {
    const now = patch.characters ?? current.characters
    patch = { ...patch, characters: [...new Set([...now, ...speakers])] }
  }
  const next = patchShot(current, patch)
  if (next === current) return
  doc.undo.stopCapturing()
  writeStoryboardShots(
    doc,
    boardId,
    shots.map((shot) => (shot === current ? next : shot)),
  )
  syncExpanded(engine, boardId, [shotId], 'unmodified')
  doc.flush()
  doc.undo.stopCapturing()
}

export function addShotSubject(engine: Engine, target: StudioShot, subjectId: string) {
  const el = engine.doc.get(subjectId)
  const name = el && mentionName(el)
  if (!el || !name || target.shot.characters.includes(name)) return
  updateShot(engine, target.boardId, target.shot.id, {
    characters: [...target.shot.characters, name],
    assetBindings: { ...target.shot.assetBindings, [name]: shotAssetBinding(el) },
  })
}

export function removeShotSubject(engine: Engine, target: StudioShot, name: string) {
  const { [name]: _removed, ...assetBindings } = target.shot.assetBindings ?? {}
  updateShot(engine, target.boardId, target.shot.id, {
    characters: target.shot.characters.filter((item) => item !== name),
    assetBindings,
  })
}

/** 剧本里第一句提到这个名字的叙述，作为设定的起点；对白行不算。 */
export function firstMention(engine: Engine, name: string) {
  for (const script of scriptsOf(engine))
    for (const line of (script.text ?? '').split('\n')) {
      const text = line.trim()
      if (text.startsWith('#') || !text.includes(name) || /^[^：:]{1,12}[：:]/.test(text)) continue
      return text.slice(0, 160)
    }
  return ''
}

/** 剪辑里一段的名字：认得出是哪一镜时用镜头标题，不用节点名 */
export function clipName(engine: Engine, el: CanvasElement | undefined, index: number) {
  const source = el?.params?.source as ShotSource | undefined
  const shot =
    source?.storyboard &&
    shotsOf(engine.doc.get(source.storyboard)).find((item) => item.id === source.shot)
  return shot ? shotTitle(shot) : (el?.name ?? `镜头 ${index + 1}`)
}
