import type { Engine } from '@plein/canvas-core'
import {
  type CanvasElement,
  connect,
  createElement,
  currentResult,
  type Edge,
  inputEdges,
  isSequenceInstance,
  manualDialogueClips,
  materializeSequenceV1,
  type NewElement,
  removeEdges,
  sequenceInstancesOf,
  setParams,
  studioCutSources,
  updateElement,
} from '@plein/doc'
import {
  arrangeSequence,
  type ArrangedClip,
  clipLines,
  clipPace,
  type CreativeDesign,
  designOf,
  normalizeDialogue,
  PaceSettings,
  SEQUENCE_TYPE,
  type SequenceClip,
  type SequenceOverlay,
  type SequenceSubtitleTrack,
  sequenceNode,
  sequenceTimeline,
  Shot,
  transitionParams,
} from '@plein/nodes'
import type { Asset } from '@plein/protocol'
import { findNode, nodeElement, placeElement } from '../../canvas/nodes'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { choiceDialog, confirmDialog } from '../../ui/Dialog'
import { sequenceInputs } from '../sequence/sequenceRead'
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

export const cutClips = studioCutSources

type Clip = ReturnType<typeof sequenceInstancesOf>[number]

/** 固定片段的 source 是独立素材卡，叙事位置由分镜绑定决定，不用生成出处猜。 */
function clipOwners(shots: readonly StudioShot[]) {
  const canvasId = useCanvas.getState().canvasId
  const live = new Map(
    shots.flatMap((shot) => (shot.video ? [[shot.video.id, shot] as const] : [])),
  )
  const byShot = new Map(shots.map((shot) => [shot.key, shot]))
  return (row: Clip) => {
    if (!row.segment) return live.get(row.source)
    const scope = row.narrative
    return scope && !scope.historical && scope.canvasId === canvasId
      ? byShot.get(`${scope.boardId}/${scope.shotId}`)
      : undefined
  }
}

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

/** 「仅导出已有镜头」暂存未采用的剪辑。保留原连线，执行图只读取 clips 里的实例。 */
interface PendingClips {
  clips: Array<{ index: number; row: Clip }>
  overlays: Array<{ index: number; overlay: SequenceOverlay }>
  key?: { original: string; partial: string }
}

function partialFilm(sequence: CanvasElement, missing: Set<string>) {
  const rows = sequenceInstancesOf(sequence)
  const pending: PendingClips = { clips: [], overlays: [] }
  const clips = rows.filter((row, index) => {
    if (row.segment || !missing.has(row.source)) return true
    pending.clips.push({ index, row })
    return false
  })
  if (!pending.clips.length || !clips.length) return
  const ids = new Set(pending.clips.map(({ row }) => row.clipInstanceId))
  const params = sequence.params!
  const patch: Record<string, unknown> = { clips, studioPendingClips: pending }
  if (Array.isArray(params.overlays)) {
    patch.overlays = params.overlays.filter((overlay: SequenceOverlay, index: number) => {
      const skipped = overlay?.clipInstanceId
        ? ids.has(overlay.clipInstanceId)
        : overlay?.clipInstanceId === undefined && overlay?.clip && missing.has(overlay.clip)
      if (skipped) pending.overlays.push({ index, overlay })
      return !skipped
    })
  }
  // 只从已有输入记录中去掉本次跳过的实例，保留其他字幕的过期检查。
  const track = params.subtitleTrack as SequenceSubtitleTrack | undefined
  if (track?.inputKey) {
    try {
      const previous = JSON.parse(track.inputKey)
      if (previous.version === 2 && Array.isArray(previous.clips)) {
        const partial = JSON.stringify({
          ...previous,
          clips: previous.clips.filter((item: { source: string }) => !ids.has(item.source)),
        })
        pending.key = { original: track.inputKey, partial }
        patch.subtitleTrack = { ...track, inputKey: partial }
      }
    } catch {
      // 无法识别的旧记录保留原样，由导出检查报告过期。
    }
  }
  return patch
}

/** 下次同步或只读预览时合回原片段，保留导出后对其他实例的手动修改。 */
function resumeFilm(engine: Engine, sequence: CanvasElement) {
  const pending = sequence.params?.studioPendingClips as PendingClips | undefined
  if (!Array.isArray(pending?.clips) || !Array.isArray(pending.overlays)) return
  const clips = sequenceInstancesOf(sequence)
  const used = new Set(clips.map((row) => row.clipInstanceId))
  for (const item of pending.clips) {
    if (!isSequenceInstance(item?.row) || !Number.isSafeInteger(item.index)) continue
    const { row, index } = item
    const edge = row.edgeId
      ? engine.doc.getEdge(row.edgeId)
      : inputEdges(engine.doc, sequence.id, 'clips').find(
          (edge) => edge.from[0] === row.source && edge.from[1] === row.port,
        )
    if (
      used.has(row.clipInstanceId) ||
      !edge ||
      edge.to[0] !== sequence.id ||
      edge.to[1] !== 'clips' ||
      edge.from[0] !== row.source ||
      edge.from[1] !== row.port
    )
      continue
    clips.splice(index, 0, row)
    used.add(row.clipInstanceId)
  }
  const patch: Record<string, unknown> = { clips, studioPendingClips: undefined }
  const params = sequence.params!
  if (pending.overlays.length && Array.isArray(params.overlays)) {
    const overlays = [...params.overlays]
    for (const item of pending.overlays) {
      if (
        item?.overlay?.id &&
        Number.isSafeInteger(item.index) &&
        !overlays.some((overlay) => overlay?.id === item.overlay.id)
      )
        overlays.splice(item.index, 0, item.overlay)
    }
    patch.overlays = overlays
  }
  const track = params.subtitleTrack as SequenceSubtitleTrack | undefined
  if (pending.key && track?.inputKey === pending.key.partial)
    patch.subtitleTrack = { ...track, inputKey: pending.key.original }
  return patch
}

/** 让剪辑跟上镜头。暂时没有选中视频时仍保留已剪过的实例。 */
export function syncFilm(
  engine: Engine,
  boards: readonly StudioBoard[],
  { readyOnly = false } = {},
): string | undefined {
  const { doc } = engine
  const shots = boards.flatMap((board) => board.shots)
  const existing = sequencesOf(engine)[0]?.id
  if (doc.readOnly) return existing
  doc.undo.stopCapturing()
  const id = existing ?? createSequence(engine, shots)
  if (!id) return undefined
  const ready = shots.filter((shot) => shot.video && shot.videoId)
  const live = new Set(shots.flatMap((shot) => (shot.video ? [shot.video.id] : [])))
  const voices = new Map(
    ready.map((shot) => [
      shot.video!.id,
      shot.voices.flatMap((voice) => (voice.needed && voice.assetId ? [voice.node!.id] : [])),
    ]),
  )
  const wantedVoices = new Set([...voices.values()].flat())
  const owner = clipOwners(shots)
  doc.ydoc.transact(() => {
    const resume = resumeFilm(engine, doc.get(id)!)
    if (resume) setParams(doc, id, resume)
    const sequence = doc.get(id)!
    if (sequence.params?.instanceVersion !== 2) {
      setParams(
        doc,
        id,
        materializeSequenceV1(id, sequence.params ?? {}, [...doc.edges()], (key) => doc.has(key)),
      )
      if ((sequence.nodeVersion ?? 1) < 2) updateElement(doc, id, { nodeVersion: 2 })
    }
    const manual = new Set(manualDialogueClips(sequence))
    const occupied = new Set<string>()
    for (const row of sequenceInstancesOf(doc.get(id)!)) {
      if (row.segment) {
        const shot = owner(row)
        if (shot) occupied.add(shot.key)
      }
      const waiting = !row.segment && live.has(row.source) && !voices.has(row.source)
      if (waiting || row.segment || manual.has(row.clipInstanceId)) {
        for (const voice of [row.dialogue, ...(row.more ?? [])]) {
          if (!voice) continue
          const node = doc.get(voice)
          if (readyOnly && waiting && node?.kind === 'node' && !currentResult(node, 'audio'))
            continue
          wantedVoices.add(voice)
        }
      }
    }
    const stale = (edge: Edge) => {
      const source = sourceOf(doc.get(edge.from[0]))
      if (!source?.storyboard) return false
      if (edge.to[1] === 'clips') return !live.has(edge.from[0])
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
      if (!before.has(shot.video!.id) && !occupied.has(shot.key) && !cut.has(shot.video!.id))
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
      if (
        !known ||
        (row.sound !== 'native' && (known.sound === 'native' || (!known.dialogue && row.dialogue)))
      )
        speaking.set(row.source, row)
    }
    const rows = instances.map((row): Clip => {
      const shot = byVideo.get(row.source)
      if (!shot || row.segment || speaking.get(row.source) !== row) return row
      const next: Clip = { ...row }
      if (!before.has(row.source) && pace) {
        next.speed = pace.speed
        next.lineGap = pace.lineGap
      }
      if (row.sound !== 'native' && !manual.has(row.clipInstanceId)) {
        const [first, ...more] = voices.get(row.source)!
        next.dialogue = first ?? ''
        if (more.length) next.more = more
        else delete next.more
      }
      if (next.sfx === undefined) next.sfx = ''
      if (!track && (row.subtitle === undefined || row.subtitle === captions[row.clipInstanceId])) {
        // 配音自带字幕；视频里自己说的话要由这里补上
        const own = shot.voices.filter((voice) => !voice.assetId || !voice.needed)
        if (own.length && row.sound !== 'native' && !manual.has(row.clipInstanceId)) {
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
    for (const shot of shots) {
      const row = shot.video && added.get(shot.video.id)
      if (row)
        ordered.splice(
          previous ? ordered.findLastIndex((item) => owner(item)?.key === previous) + 1 : 0,
          0,
          row,
        )
      if (
        occupied.has(shot.key) ||
        (shot.video && (shot.videoId || before.has(shot.video.id)) && !cut.has(shot.video.id))
      )
        previous = shot.key
    }
    const clips = [...ordered, ...[...added.values()].filter((row) => !ordered.includes(row))]
    if (
      JSON.stringify(clips) !== JSON.stringify(now.params?.clips) ||
      JSON.stringify(captions) !== JSON.stringify(now.params?.[AUTO_CAPTIONS] ?? {})
    )
      setParams(doc, id, { clips, [AUTO_CAPTIONS]: captions })
    if (readyOnly) {
      const subset = partialFilm(
        doc.get(id)!,
        new Set([...live].filter((source) => !voices.has(source))),
      )
      if (subset) setParams(doc, id, subset)
    }
  }, doc.origin)
  doc.flush()
  doc.undo.stopCapturing()
  return id
}

export interface FilmClip {
  shot: StudioShot
  clipInstanceId?: string
  /** 逐片段原声音量，已应用仅配音模式。 */
  volume: number
  voiceIds: string[]
  /** 这段仍会跟随分镜新生成的配音。 */
  followsVoice: boolean
  start: number
  length: number
  /** 从素材第几秒开始用 */
  from: number
  speed: number
  lineGap?: number
  /** 台词和字幕均按成片绝对时间，可能跨过剪辑点。 */
  lines: Array<{ assetId: string; start: number; duration: number }>
  cues: Array<{ start: number; end: number; text: string }>
}

interface PreviewRow {
  shot: StudioShot
  clip: ArrangedClip
  followsVoice: boolean
}

/** 独立素材不绑定任何分镜，也不进入分镜补生成的范围。 */
function independentShot(engine: Engine, row: Clip, index: number): StudioShot {
  const key = 'clip/' + row.clipInstanceId
  return {
    key,
    boardId: '',
    shot: Shot.parse({ id: key, no: index }),
    index,
    title: engine.doc.get(row.source)?.name ?? '独立片段',
    voices: [],
    state: 'video',
  }
}

/** 先按实例和实际连线定位素材，再读取时长。手选对白可能来自分镜之外。 */
export function filmPreview(engine: Engine, shots: readonly StudioShot[]) {
  const current = sequencesOf(engine)[0]
  const resumed =
    current &&
    (current.params?.instanceVersion === 2
      ? resumeFilm(engine, current)
      : materializeSequenceV1(current.id, current.params ?? {}, [...engine.doc.edges()], (id) =>
          engine.doc.has(id),
        ))
  const sequence =
    current && resumed ? { ...current, params: { ...current.params, ...resumed } } : current
  const cut = new Set(cutClips(sequence))
  const pace = sequence
    ? PaceSettings.safeParse(sequence.params?.studioPacing).data
    : filmDesign(engine, shots).pacing?.pacing
  const owner = clipOwners(shots)
  const rows = sequence ? sequenceInstancesOf(sequence) : []
  const manual = new Set(manualDialogueClips(sequence))
  const inputs = sequence && rows.length ? sequenceInputs(engine, sequence.id) : undefined
  const arranged = arrangeSequence(
    { instanceVersion: 2, clips: rows as SequenceClip[] },
    { clips: inputs?.values('clips') ?? [], dialogue: inputs?.values('dialogue') ?? [] },
  )
  const params = sequence?.params
  const settings = sequenceNode.params.safeParse({
    // 清单始终提供可用字幕；是否显示由播放器开关决定。
    subtitles: true,
    transition: params?.transition,
    transitionDuration: params?.transitionDuration,
    subtitleTrack: params?.subtitleTrack && { inputKey: '', ...params.subtitleTrack },
  })
  const timing = settings.success ? settings.data : sequenceNode.params.parse({})
  const captions = params?.[AUTO_CAPTIONS] as Record<string, string> | undefined
  const voiceByNode = new Map(
    shots.flatMap((shot) =>
      shot.voices.flatMap((voice) => (voice.node ? [[voice.node.id, voice.text] as const] : [])),
    ),
  )
  const cue = (line: ArrangedClip['dialogue']) =>
    line?.assetId
      ? {
          ...line,
          caption: line.caption ?? (line.source && voiceByNode.get(line.source)),
        }
      : undefined

  // 剪辑决定实例顺序；尚未入剪辑的分镜仍在原位置占位。
  const queue = rows.flatMap((row, i) => {
    const base = owner(row)
    const clip = arranged[i]!
    if (
      !base &&
      !row.segment &&
      (!clip.clip.assetId || sourceOf(engine.doc.get(row.source))?.storyboard)
    )
      return []
    return [{ base: base ?? independentShot(engine, row, i + 1), row, clip, independent: !base }]
  })
  const placed = new Set(queue.map(({ base }) => base.key))
  const seen = new Set<string>()
  const list: PreviewRow[] = []
  const push = (base: StudioShot, row?: Clip, arranged?: ArrangedClip) => {
    const clip: ArrangedClip = arranged
      ? { ...arranged }
      : {
          clip: { type: 'video', kind: 'video', assetId: base.videoId ?? '' },
          in: 0,
          speed: pace?.speed ?? 1,
          volume: 1,
          lineDelay: 0,
          lineGap: pace?.lineGap,
          more: [],
        }
    const shot = clip.clip.assetId ? { ...base, videoId: clip.clip.assetId } : base
    const followsVoice =
      !row || (!row.segment && row.sound !== 'native' && !manual.has(row.clipInstanceId))
    clip.dialogue = cue(clip.dialogue)
    clip.more = clip.more.flatMap((line) => cue(line) ?? [])
    if (row && !followsVoice && clip.subtitle === captions?.[row.clipInstanceId])
      delete clip.subtitle
    // 剪开的后半段由时间线延续前一句，不能从头再配一次。
    if (followsVoice && !seen.has(base.key)) {
      if (!row?.dialogue && !row?.more?.length && !clipLines(clip).length) {
        const [first, ...more] = shot.voices.flatMap((voice) =>
          voice.needed && voice.assetId
            ? [
                {
                  type: 'audio' as const,
                  kind: 'audio' as const,
                  assetId: voice.assetId,
                  caption: voice.text,
                },
              ]
            : [],
        )
        clip.dialogue = first
        clip.more = more
      }
      if (clip.subtitle === undefined && !clipLines(clip).length && !row?.dialogue)
        clip.subtitle = shot.voices.map((voice) => voice.text).join('\n')
    }
    list.push({ shot, clip, followsVoice })
    seen.add(base.key)
  }
  let cursor = 0
  const next = () => {
    const item = queue[cursor++]
    if (item) push(item.base, item.row, item.clip)
  }
  for (const shot of shots) {
    if (!placed.has(shot.key)) {
      if (!shot.video || !cut.has(shot.video.id)) push(shot)
      continue
    }
    while (queue[cursor]?.independent) next()
    next()
    while (queue[cursor] && seen.has(queue[cursor]!.base.key)) next()
  }
  while (cursor < queue.length) next()
  const assetIds = list.flatMap(({ shot, clip }) => [
    ...(shot.videoId ? [shot.videoId] : []),
    ...clipLines(clip).map((line) => line.assetId),
  ])
  return {
    assetIds,
    clips: (meta: (assetId: string) => Asset | undefined): FilmClip[] => {
      const tl = sequenceTimeline(
        timing,
        list.map((item) => item.clip),
        {
          clips: list.map(({ shot, clip }) => {
            const asset = shot.videoId ? meta(shot.videoId) : undefined
            return (
              asset?.videoDuration ??
              clip.segment?.duration ??
              asset?.duration ??
              clip.out ??
              Math.max(clip.in + 0.1, shot.shot.duration)
            )
          }),
          dialogue: list.map(({ clip }) =>
            clip.dialogue ? meta(clip.dialogue.assetId)?.duration : undefined,
          ),
          more: list.map(({ clip }) => clip.more.map((line) => meta(line.assetId)?.duration)),
        },
      )
      return list.map(({ shot, clip, followsVoice }, i) => {
        const time = tl.clips[i]!
        const voiceIds = clipLines(clip).map((line) => line.assetId)
        return {
          shot,
          clipInstanceId: clip.clipInstanceId,
          volume: clip.volume,
          voiceIds,
          followsVoice,
          start: time.start,
          length: time.length,
          from: clip.in,
          speed: clip.speed,
          lineGap: clip.lineGap,
          lines: time.lines.map((line, j) => ({ ...line, assetId: voiceIds[j]! })),
          cues: time.cues,
        }
      })
    },
  }
}

export function filmClips(
  engine: Engine,
  shots: readonly StudioShot[],
  meta: (assetId: string) => Asset | undefined,
) {
  return filmPreview(engine, shots).clips(meta)
}

/** 按实际入片的镜头提示缺少的素材，同一镜剪成几段也只发起一次配音。 */
export function filmScope(
  boards: readonly StudioBoard[],
  clips: readonly FilmClip[],
  exporting = false,
) {
  const shots = [...new Map(clips.map(({ shot }) => [shot.key, shot])).values()]
  const eligible = new Set(
    clips.flatMap(({ shot, followsVoice }) =>
      followsVoice && (shot.videoId || (!exporting && shot.imageId)) ? [shot.key] : [],
    ),
  )
  const voiceBoards = boards.map((board) => ({
    ...board,
    shots: board.shots.filter((item) => eligible.has(item.key)),
  }))
  return {
    shots,
    voiceBoards,
    silent: missingVoices(voiceBoards.flatMap((board) => board.shots)).length,
  }
}

/** 要另外配音、还没配的台词 */
export const missingVoices = (shots: readonly StudioShot[]) =>
  shots.flatMap((shot) => shot.voices.filter((voice) => voice.needed && !voice.assetId))

/** 记录用户确认的具体台词。旧分镜还没展开时，沿用展开命令的稳定 ID 规则。 */
function voiceRequests(shot: StudioShot) {
  const lines = normalizeDialogue(shot.shot.id, shot.shot.dialogue)
  return missingVoices([shot]).map((voice) => ({
    key: JSON.stringify([
      shot.boardId,
      shot.shot.id,
      lines[voice.line]?.id,
      voice.character,
      voice.text,
    ]),
    node: voice.node,
  }))
}

/** 把缺的配音一次配齐：没有配音节点的先补上。 */
export async function generateVoices(
  engine: Engine,
  boards: readonly StudioBoard[],
  { ask = true }: { ask?: boolean } = {},
) {
  const requested = new Set(
    boards.flatMap((board) => board.shots.flatMap(voiceRequests)).map((request) => request.key),
  )
  const count = requested.size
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
  if (useCanvas.getState().engine !== engine || engine.doc.readOnly) return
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
  // 展开会补出配音节点，但不能把同一分镜表里已跳过的镜头或新增台词带进来。
  const queue = studioBoards(engine, catalog).flatMap((board) => {
    const plan = engine.doc.get(board.id)
    return board.shots
      .flatMap(voiceRequests)
      .flatMap(({ key, node }) => (node && plan && requested.delete(key) ? [{ plan, node }] : []))
  })
  for (const { plan, node } of queue) {
    if (engine.doc.get(plan.id) !== plan || engine.doc.get(node.id) !== node || isBusy(node))
      continue
    if (!(await runById(engine, node.id))) return
  }
}

/** 一个镜头视频都没有：说明原因，并直接给出能补上的操作。 */
export function offerVideos(engine: Engine, shots: readonly StudioShot[], purpose: string) {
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
  const clips = filmClips(
    engine,
    boards.flatMap((board) => board.shots),
    () => undefined,
  )
  const { shots, voiceBoards, silent } = filmScope(boards, clips, true)
  if (!shots.length) return useCanvas.getState().notify('当前剪辑没有可导出的镜头')
  const missing = shots.filter((shot) => !shot.videoId)
  if (missing.length === shots.length) return offerVideos(engine, shots, '导出')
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
    if (answer === 'alternate') return generateVoices(engine, voiceBoards)
    if (!answer) return
  }
  if (useCanvas.getState().engine !== engine || engine.doc.readOnly) return
  const id = syncFilm(engine, boards, { readyOnly: missing.length > 0 })
  if (!id) return
  const pending = engine.doc.get(id)?.params?.studioPendingClips
  if (
    !(await runById(engine, id)) &&
    pending &&
    useCanvas.getState().engine === engine &&
    !engine.doc.readOnly
  ) {
    const sequence = engine.doc.get(id)
    if (
      !sequence ||
      JSON.stringify(sequence.params?.studioPendingClips) !== JSON.stringify(pending)
    )
      return
    const resume = resumeFilm(engine, sequence)
    if (resume) {
      setParams(engine.doc, id, resume)
      engine.doc.flush()
    }
  }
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
