import type { Engine } from '@plein/canvas-core'
import {
  type CanvasElement,
  connect,
  createElement,
  currentResult,
  type Edge,
  inputEdges,
  materializeSequenceV1,
  type NewElement,
  removeEdges,
  sequenceInstancesOf,
  setParams,
  updateElement,
} from '@plein/doc'
import {
  captionLines,
  clipPace,
  type CreativeDesign,
  designOf,
  PaceSettings,
  SEQUENCE_TYPE,
  transitionParams,
  LINE_GAP,
} from '@plein/nodes'
import type { Asset } from '@plein/protocol'
import { findNode, nodeElement, placeElement } from '../../canvas/nodes'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { choiceDialog, confirmDialog } from '../../ui/Dialog'
import { expandShots, type ShotSource } from '../storyboard/model'
import { ensureExpanded, generateShots, runById } from './actions'
import { isBusy, sequencesOf, studioBoards, type StudioBoard, type StudioShot } from './model'

/**
 * 成片：剪辑（序列节点）始终由镜头推出来，用户不需要连线。
 * 已有视频的镜头按顺序放进剪辑，配音和字幕跟着镜头走；用户在剪辑台做过的修剪、换位和音量都保留。
 */

const sourceOf = (el: CanvasElement | undefined) => el?.params?.source as ShotSource | undefined
/** 记下自动填的字幕，之后只更新它，不碰用户改过的 */
const AUTO_CAPTIONS = 'studioCaptions'
/** 精剪里手动去掉的镜头（视频节点 id），之后不再自动放回来 */
export const CUT_CLIPS = 'studioCut'

export const cutClips = (sequence: CanvasElement | undefined): string[] => {
  const value = sequence?.params?.[CUT_CLIPS]
  return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []
}

type Clip = ReturnType<typeof sequenceInstancesOf>[number]

export const aspectOf = (shots: readonly StudioShot[]) => {
  const value = shots.map((shot) => shot.image?.params?.aspectRatio).find(Boolean)
  const [w, h] = String(value ?? '16:9')
    .split(':')
    .map(Number)
  return w && h && w < h ? '9:16' : '16:9'
}

export function filmDesign(engine: Engine, shots: readonly StudioShot[]) {
  return designOf(shots[0] && engine.doc.get(shots[0].boardId)?.params?.creativeDefaults)
}

export function filmDefaults(design: CreativeDesign) {
  return {
    ...(design.transition && transitionParams(design.transition)),
    ...(design.pacing?.pacing && { studioPacing: design.pacing.pacing }),
    ...(design.music && { studioMusic: design.music.template }),
  }
}

export function applyFilmDesign(engine: Engine, design: CreativeDesign) {
  const sequence = sequencesOf(engine)[0]
  if (!sequence || engine.doc.readOnly) return
  const patch: Record<string, unknown> = filmDefaults(design)
  if (design.pacing?.pacing && Array.isArray(sequence.params?.clips)) {
    const timing = clipPace(design.pacing)
    patch.clips = sequence.params.clips.map((c) => ({ ...c, ...timing }))
  }
  if (Object.keys(patch).length) setParams(engine.doc, sequence.id, patch)
}

export function createSequence(engine: Engine, shots: readonly StudioShot[]) {
  const info = findNode(useCatalog.getState().catalog, SEQUENCE_TYPE)
  if (!info || engine.doc.readOnly) return undefined
  const rect = engine.camera.viewRect
  const base = nodeElement(info)
  const id = placeElement(
    engine,
    {
      ...base,
      params: {
        ...base.params,
        aspectRatio: aspectOf(shots),
        ...filmDefaults(filmDesign(engine, shots)),
      },
    },
    { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 },
  )
  engine.selection.clear()
  return id
}

/** 让剪辑跟上镜头：补上新出的视频和配音，去掉还没有结果或已经删掉的，返回剪辑节点 id。 */
export function syncFilm(engine: Engine, boards: readonly StudioBoard[]): string | undefined {
  const { doc } = engine
  const shots = boards.flatMap((board) => board.shots)
  const existing = sequencesOf(engine)[0]?.id
  if (doc.readOnly) return existing
  doc.undo.stopCapturing()
  const id = existing ?? createSequence(engine, shots)
  if (!id) return undefined
  const ready = shots.filter((shot) => shot.video && shot.videoId)
  const voices = new Map(
    ready.map((shot) => [
      shot.video!.id,
      shot.voices.flatMap((voice) => (voice.needed && voice.assetId ? [voice.node!.id] : [])),
    ]),
  )
  const wantedVoices = new Set([...voices.values()].flat())
  doc.ydoc.transact(() => {
    const sequence = doc.get(id)!
    if (sequence.params?.instanceVersion !== 2) {
      setParams(
        doc,
        id,
        materializeSequenceV1(id, sequence.params ?? {}, [...doc.edges()], (key) => doc.has(key)),
      )
      if ((sequence.nodeVersion ?? 1) < 2) updateElement(doc, id, { nodeVersion: 2 })
    }
    const stale = (edge: Edge) => {
      const source = sourceOf(doc.get(edge.from[0]))
      if (!source?.storyboard) return false
      if (edge.to[1] === 'clips') return !voices.has(edge.from[0])
      if (edge.to[1] === 'dialogue') return !wantedVoices.has(edge.from[0])
      return edge.to[1] === 'sfx' && !doc.get(edge.from[0])?.results?.length
    }
    removeEdges(
      doc,
      inputEdges(doc, id)
        .filter(stale)
        .map((edge) => edge.id),
    )
    const before = new Set(sequenceInstancesOf(doc.get(id)!).map((row) => row.source))
    const cut = new Set(cutClips(doc.get(id)))
    for (const shot of ready) {
      if (!before.has(shot.video!.id) && !cut.has(shot.video!.id))
        connect(doc, [shot.video!.id, 'video'], [id, 'clips'])
    }
    for (const voice of wantedVoices) connect(doc, [voice, 'audio'], [id, 'dialogue'])
    const now = doc.get(id)!
    const track = !!now.params?.subtitleTrack
    const captions = { ...(now.params?.[AUTO_CAPTIONS] as Record<string, string> | undefined) }
    const byVideo = new Map(ready.map((shot) => [shot.video!.id, shot]))
    // 剪开的几段里只有一段带台词，其余保持用户剪出来的样子
    const instances = sequenceInstancesOf(now)
    const pace = PaceSettings.safeParse(now.params?.studioPacing).data
    const speaking = new Map<string, Clip>()
    for (const row of instances) {
      const known = speaking.get(row.source)
      if (!known || (!known.dialogue && row.dialogue)) speaking.set(row.source, row)
    }
    const rows = instances.map((row): Clip => {
      const shot = byVideo.get(row.source)
      if (!shot || row.segment || speaking.get(row.source) !== row) return row
      const [first, ...more] = voices.get(row.source)!
      const next: Clip = { ...row, dialogue: first ?? '' }
      if (!before.has(row.source) && pace) {
        next.speed = pace.speed
        next.lineGap = pace.lineGap
      }
      if (more.length) next.more = more
      else delete next.more
      if (next.sfx === undefined) next.sfx = ''
      if (!track && (row.subtitle === undefined || row.subtitle === captions[row.clipInstanceId])) {
        // 配音自带字幕；视频里自己说的话要由这里补上
        const own = shot.voices.filter((voice) => !voice.assetId || !voice.needed)
        if (own.length) {
          next.subtitle = shot.voices.map((voice) => voice.text).join('\n')
          captions[row.clipInstanceId] = next.subtitle
        } else {
          delete next.subtitle
          delete captions[row.clipInstanceId]
        }
      }
      return next
    })
    // 新片段插到前一镜后面；已有片段的先后是用户剪出来的，不重排
    const ordered = rows.filter((row) => before.has(row.source))
    const added = new Map(
      rows.filter((row) => !before.has(row.source)).map((row) => [row.source, row]),
    )
    let previous: string | undefined
    for (const shot of ready) {
      const row = added.get(shot.video!.id)
      if (row) ordered.splice(ordered.findLastIndex((item) => item.source === previous) + 1, 0, row)
      previous = shot.video!.id
    }
    const clips = [...ordered, ...[...added.values()].filter((row) => !ordered.includes(row))]
    if (
      JSON.stringify(clips) !== JSON.stringify(now.params?.clips) ||
      JSON.stringify(captions) !== JSON.stringify(now.params?.[AUTO_CAPTIONS] ?? {})
    )
      setParams(doc, id, { clips, [AUTO_CAPTIONS]: captions })
  }, doc.origin)
  doc.flush()
  doc.undo.stopCapturing()
  return id
}

export interface FilmClip {
  shot: StudioShot
  start: number
  length: number
  /** 从素材第几秒开始用 */
  from: number
  speed: number
  lineGap?: number
  lineDelay?: number
  /** 剪开的后半段不重复念台词 */
  silent?: boolean
  /** 这一段依次显示的字幕，时间从片段开头算起；和导出用的是同一份 */
  cues: FilmCue[]
}

export interface FilmCue {
  start: number
  end: number
  text: string
}

/** 精剪里改过的字幕优先，没改过才按台词排 */
function clipCues(
  shot: StudioShot,
  length: number,
  silent: boolean,
  row: Clip | undefined,
  track: { cues?: unknown } | undefined,
): FilmCue[] {
  if (row && Array.isArray(track?.cues))
    return (track.cues as Array<FilmCue & { source?: string; hidden?: boolean }>).filter(
      (cue) => cue.source === row.clipInstanceId && !cue.hidden && cue.text.trim(),
    )
  const written = row?.subtitle?.trim()
  if (!written && silent) return []
  return captionLines(written || shot.voices.map((voice) => voice.text).join('\n'), length)
}

/** 播放清单：剪辑里已有的按剪辑的顺序和修剪来，还没有视频的镜头用画面顶上。 */
export function filmClips(
  engine: Engine,
  shots: readonly StudioShot[],
  meta: (assetId: string) => Asset | undefined,
): FilmClip[] {
  const sequence = sequencesOf(engine)[0]
  const cut = new Set(cutClips(sequence))
  const pace = sequence
    ? PaceSettings.safeParse(sequence.params?.studioPacing).data
    : filmDesign(engine, shots).pacing?.pacing
  const track = sequence?.params?.subtitleTrack as { cues?: unknown } | undefined
  const byVideo = new Map(
    shots.flatMap((shot) => (shot.videoId ? [[shot.video!.id, shot] as const] : [])),
  )
  // 剪辑里换过位、剪开过的按剪辑来：只在已进剪辑的镜头占着的位置上放
  const queue = (sequence ? sequenceInstancesOf(sequence) : []).filter((row) =>
    byVideo.has(row.source),
  )
  const placed = new Set(queue.map((row) => row.source))
  const seen = new Set<string>()
  const clips: FilmClip[] = []
  let at = 0
  const push = (shot: StudioShot, row?: Clip) => {
    const full = shot.videoId ? meta(shot.videoId)?.duration : undefined
    const from = row?.in ?? 0
    const speed = row?.speed ?? (row ? 1 : (pace?.speed ?? 1))
    const end = Math.min(row?.out ?? Infinity, full ?? Infinity)
    const length = Number.isFinite(end)
      ? Math.max(0.1, (end - from) / speed)
      : shot.shot.duration / speed
    const silent = !!row && seen.has(row.source)
    const cues = clipCues(shot, length, silent, row, track)
    clips.push({
      shot,
      start: at,
      length,
      from,
      speed,
      silent,
      cues,
      lineGap: row?.lineGap ?? (row ? LINE_GAP : (pace?.lineGap ?? LINE_GAP)),
      lineDelay: row?.lineDelay ?? 0,
    })
    if (row) seen.add(row.source)
    at += length
  }
  const next = () => {
    const row = queue.shift()
    if (row) push(byVideo.get(row.source)!, row)
  }
  for (const shot of shots) {
    if (!shot.videoId || !placed.has(shot.video!.id)) {
      if (!shot.videoId || !cut.has(shot.video!.id)) push(shot)
      continue
    }
    next()
    while (queue[0] && seen.has(queue[0].source)) next()
  }
  return clips
}

/** 要另外配音、还没配的台词 */
export const missingVoices = (shots: readonly StudioShot[]) =>
  shots.flatMap((shot) => shot.voices.filter((voice) => voice.needed && !voice.assetId))

/** 把缺的配音一次配齐：没有配音节点的先补上。 */
export async function generateVoices(
  engine: Engine,
  boards: readonly StudioBoard[],
  { ask = true }: { ask?: boolean } = {},
) {
  const count = missingVoices(boards.flatMap((board) => board.shots)).length
  if (
    !count ||
    (ask &&
      !(await confirmDialog({
        title: `生成 ${count} 句配音`,
        message: `将逐句调用配音模型，共 ${count} 次。角色使用「主体」页中选择的音色。`,
        confirmLabel: '开始配音',
      })))
  )
    return
  const catalog = useCatalog.getState().catalog
  for (const board of boards) {
    const shots = board.shots.filter((shot) => missingVoices([shot]).length)
    if (!shots.length) continue
    ensureExpanded(engine, board.id)
    expandShots(
      engine,
      board.id,
      shots.map((shot) => shot.shot.id),
      catalog,
      { mode: 'update' },
    )
  }
  const wanted = new Set(boards.map((board) => board.id))
  for (const shot of studioBoards(engine, catalog)
    .filter((board) => wanted.has(board.id))
    .flatMap((board) => board.shots))
    for (const voice of missingVoices([shot]))
      if (voice.node && !(await runById(engine, voice.node.id))) return
}

/** 一个镜头视频都没有：说明原因，并直接给出能补上的操作。 */
export function offerVideos(engine: Engine, boards: readonly StudioBoard[], purpose: string) {
  const shots = boards.flatMap((board) => board.shots)
  const pictures = shots.filter((shot) => !shot.imageId)
  const role = pictures.length ? 'image' : 'video'
  useCanvas.getState().notify(`还没有镜头视频，暂时无法${purpose}`, {
    label: role === 'image' ? '生成画面' : '生成视频',
    run: () =>
      void generateShots(engine, role, byBoard(pictures.length ? pictures : shots), {
        reuseExisting: true,
      }),
  })
}

/** 导出 MP4：缺视频时先问，配音没配完也说清楚。 */
export async function exportFilm(engine: Engine, boards: readonly StudioBoard[]) {
  const shots = boards.flatMap((board) => board.shots)
  const missing = shots.filter((shot) => !shot.videoId)
  const silent = missingVoices(shots.filter((shot) => shot.videoId)).length
  if (missing.length === shots.length) return offerVideos(engine, boards, '导出')
  if (missing.length) {
    const answer = await choiceDialog({
      title: `${missing.length} 个镜头缺少视频`,
      message: `可以先生成缺少的视频，或仅导出已有的 ${shots.length - missing.length} 个镜头。`,
      confirmLabel: '仅导出已有镜头',
      alternateLabel: '生成缺少的视频',
      cancelLabel: '取消',
    })
    if (answer === 'alternate') {
      const pictures = missing.filter((shot) => !shot.imageId)
      const batch = pictures.length ? pictures : missing
      await generateShots(engine, pictures.length ? 'image' : 'video', byBoard(batch), {
        reuseExisting: true,
      })
      return
    }
    if (!answer) return
  }
  if (silent) {
    const answer = await choiceDialog({
      title: `${silent} 句台词缺少配音`,
      message: '直接导出时，这些台词仅显示字幕。',
      confirmLabel: '直接导出',
      alternateLabel: '生成配音',
      cancelLabel: '取消',
    })
    if (answer === 'alternate') return generateVoices(engine, boards)
    if (!answer) return
  }
  const id = syncFilm(engine, boards)
  if (id) await runById(engine, id)
}

/** 全片画幅：以后新加的镜头和导出的成片都跟着它。 */
export function setMainAspect(engine: Engine, boardIds: readonly string[], ratio: string) {
  const [w, h] = ratio.split(':').map(Number)
  if (!w || !h || engine.doc.readOnly) return
  const aspectRatio = w < h ? '9:16' : '16:9'
  for (const id of boardIds) setParams(engine.doc, id, { aspectRatio })
  const sequence = sequencesOf(engine)[0]
  if (sequence) setParams(engine.doc, sequence.id, { aspectRatio })
  engine.doc.flush()
}

export const byBoard = (shots: readonly StudioShot[]) =>
  [...new Set(shots.map((shot) => shot.boardId))].map((boardId) => ({
    boardId,
    shotIds: shots.filter((shot) => shot.boardId === boardId).map((shot) => shot.shot.id),
  }))

/** 换配乐：素材或生成节点连到剪辑的配乐上，原来那条断开。 */
export function setMusic(
  engine: Engine,
  sequenceId: string,
  sourceId: string | null,
  port = 'audio',
) {
  const { doc } = engine
  doc.undo.stopCapturing()
  if (sourceId) connect(doc, [sourceId, port], [sequenceId, 'music'])
  else
    removeEdges(
      doc,
      inputEdges(doc, sequenceId, 'music').map((edge) => edge.id),
    )
  doc.flush()
  doc.undo.stopCapturing()
}

const besideSequence = (engine: Engine, sequenceId: string) => {
  const rect = engine.doc.worldRect(sequenceId)
  return {
    x: Math.round((rect?.x ?? 0) - 400),
    y: Math.round((rect?.y ?? 0) + (rect?.h ?? 0) + 40),
  }
}

export function placeMusic(engine: Engine, sequenceId: string, asset: Asset) {
  const id = createElement(engine.doc, {
    kind: 'audio',
    assetId: asset.id,
    name: asset.name || '配乐',
    ...besideSequence(engine, sequenceId),
    w: 320,
    h: 96,
  } as NewElement)
  setMusic(engine, sequenceId, id)
}

export async function generateMusic(
  engine: Engine,
  sequenceId: string,
  prompt: string,
  seconds: number,
) {
  const info = findNode(useCatalog.getState().catalog, 'plein/music')
  if (!info) return
  const current = inputEdges(engine.doc, sequenceId, 'music')
    .map((edge) => engine.doc.get(edge.from[0]))
    .find((el) => el?.nodeType === 'plein/music')
  const params = { prompt, duration: Math.round(Math.min(300, Math.max(5, seconds))) }
  let id = current?.id
  if (id) setParams(engine.doc, id, params)
  else {
    const base = nodeElement(info)
    id = createElement(engine.doc, {
      ...base,
      ...besideSequence(engine, sequenceId),
      params: { ...base.params, ...params },
    } as NewElement)
    setMusic(engine, sequenceId, id)
  }
  engine.doc.flush()
  await runById(engine, id)
}

export function musicOf(engine: Engine, sequenceId: string) {
  const el = inputEdges(engine.doc, sequenceId, 'music')
    .map((edge) => engine.doc.get(edge.from[0]))
    .find(Boolean)
  if (!el) return undefined
  const value = el.kind === 'node' ? currentResult(el)?.value : undefined
  return {
    assetId: el.kind === 'audio' ? el.assetId : value?.type === 'audio' ? value.assetId : undefined,
    busy: isBusy(el),
    error: el.run?.status === 'failed' ? el.run.error : undefined,
    prompt: String(el.params?.prompt ?? ''),
  }
}
