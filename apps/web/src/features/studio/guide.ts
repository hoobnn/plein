import type { Engine } from '@plein/canvas-core'
import { type CreativeDesign, designSubset, visualText } from '@plein/nodes'
import {
  type CanvasElement,
  createElement,
  currentResult,
  inputEdges,
  scriptDocument,
  setParams,
  setText,
} from '@plein/doc'
import type { Catalog } from '@plein/protocol'
import { create } from 'zustand'
import { describeFailure } from '../../canvas/runStatus'
import { selectedModel } from '../../canvas/modelParams'
import { findNode, nodeElement, placeElement } from '../../canvas/nodes'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { confirmDialog } from '../../ui/Dialog'
import { FILM_SETTINGS, type FilmSettings } from './settings'
import { connectedBoard } from '../script/storyboard'
import { useLibrary } from '../library/store'
import { drawSubjects, generateShots, reuseSaved, runById, splitScript } from './actions'
import { byBoard, generateMusic, generateVoices, missingVoices, musicOf, syncFilm } from './film'
import { savedInStory, savedMatches } from './known'
import {
  isBusy,
  needsLook,
  scriptsOf,
  sequencesOf,
  shotResult,
  type StudioBoard,
  type StudioSubject,
} from './model'

/**
 * 带着做完一部片子：看文档就知道做到哪了，下一步该做什么，不另存进度。
 * 用户说一句想拍什么，故事、镜头、画面自动做完；做视频最花钱，开始前停下来让用户看一眼。
 */

export interface Idea {
  text: string
  look: string
  styleImages?: string[]
  creativeDefaults?: CreativeDesign
  defaultDuration?: number
  aspectRatio: '9:16' | '16:9'
  shotCount: number
}

export type Step =
  | 'write'
  | 'split'
  | 'cast'
  | 'pictures'
  | 'videos'
  | 'voices'
  | 'music'
  | 'film'
  | 'done'

export interface Failure {
  text: string
  /** 密钥或余额的问题，要去设置里修 */
  settings: boolean
  /** 需要更换模型才能继续的镜头 */
  shot?: string
}

export interface Progress {
  step: Step
  /** 这一步已经做好几个、一共几个 */
  ready: number
  total: number
  busy: boolean
  /** 正在进行的任务开始时间 */
  since?: number
  failure?: Failure
  filmId?: string
  /** 剧本还是空的，写好才能开始这一步 */
  empty?: boolean
}

const IDEA = 'studioIdea'
const SPLIT = 'studioSplit'
const ASPECT_KEY = 'plein:aspect:v1'
const DRAFT = 'studioDraft'
const STORY = 'studioStory'

/** 做竖屏短剧的人一直做竖屏：新故事沿用上次的画幅 */
export const lastAspect = (): '9:16' | '16:9' => {
  try {
    return localStorage.getItem(ASPECT_KEY) === '9:16' ? '9:16' : '16:9'
  } catch {
    return '16:9'
  }
}
export const rememberAspect = (value: string) => {
  try {
    localStorage.setItem(ASPECT_KEY, value)
  } catch {
    // 记不住就每次再选
  }
}

/** 还没拆镜头时，画幅、画风这些要求先记在剧本上 */
export const splitWishes = (script: CanvasElement | undefined) =>
  (script?.params?.[SPLIT] ?? {}) as Parameters<typeof splitScript>[2]
export const wishSplit = (engine: Engine, script: CanvasElement, patch: Record<string, unknown>) =>
  setParams(engine.doc, script.id, { [SPLIT]: { ...splitWishes(script), ...patch } })

const usable = (catalog: Catalog | null, type: string) => {
  const info = findNode(catalog, type)
  return !!info && !!selectedModel(catalog, info, info.defaults)
}

/** 做一部片子必须有、但还没接好的能力 */
export function missingAbilities(catalog: Catalog | null) {
  if (!catalog) return []
  return (
    [
      ['plein/llm', '编写故事'],
      ['plein/storyboard', '拆分镜头'],
      ['plein/image', '生成画面'],
      ['plein/video', '生成视频'],
    ] as const
  ).flatMap(([type, label]) => (usable(catalog, type) ? [] : [label]))
}

const failed = (el: CanvasElement | undefined): Failure | undefined => {
  if (el?.run?.status !== 'failed') return undefined
  const { title, detail, settings, switchModel } = describeFailure(el.run)
  if (switchModel)
    return {
      text: `${title}，请更换视频模型，或改用动画类画风后重新生成画面`,
      settings,
      shot: (el.params?.source as { shot?: string } | undefined)?.shot,
    }
  if (el.run.errorCode === 'content_policy')
    return { text: '内容未通过平台审核，请修改描述后重试', settings }
  return { text: el.run.errorCode === 'unknown' && detail ? detail : title, settings }
}

const draftOf = (engine: Engine, scriptId: string) =>
  [...engine.doc.elements()].find((el) => el.params?.[DRAFT] === scriptId)

/** 还缺参考图的主体 */
const undrawn = (subjects: readonly StudioSubject[]) =>
  subjects.filter((item) => needsLook(item) && !item.images.length)

/** 做到哪了。没有故事时返回空，由起始页接手。 */
export function progressOf(
  engine: Engine,
  boards: readonly StudioBoard[],
  subjects: readonly StudioSubject[],
  catalog: Catalog | null,
  skipped: ReadonlySet<Step>,
): Progress | null {
  const { doc } = engine
  const shots = boards.flatMap((board) => board.shots)
  const script = scriptsOf(engine)[0]
  if (!shots.length) {
    if (!script) return null
    if (!script.text?.trim()) {
      // 从剧本开始：先占住这一条，开始打字时页面不会突然下移
      if (!script.params?.[IDEA])
        return { step: 'split', ready: 0, total: 1, busy: false, empty: true }
      const draft = draftOf(engine, script.id)
      return {
        step: 'write',
        ready: 0,
        total: 1,
        busy: isBusy(draft),
        since: draft?.run?.startedAt,
        failure: failed(draft),
      }
    }
    const boardId = connectedBoard(doc, script.id)
    const board = boardId ? doc.get(boardId) : undefined
    return {
      step: 'split',
      ready: 0,
      total: 1,
      busy: isBusy(board),
      since: board?.run?.startedAt,
      failure: failed(board),
    }
  }
  const usedSubjects = subjects.filter(needsLook)
  const noFace = undrawn(subjects)
  const noPicture = shots.filter((shot) => !shot.imageId && !shot.videoId)
  if (noFace.length && noPicture.length && !skipped.has('cast')) {
    const nodes = noFace.flatMap((item) =>
      item.id ? inputEdges(doc, item.id, 'references').map((edge) => doc.get(edge.from[0])) : [],
    )
    return {
      step: 'cast',
      ready: usedSubjects.length - noFace.length,
      total: usedSubjects.length,
      busy: noFace.some((item) => item.running),
      failure: nodes.map(failed).find(Boolean),
    }
  }
  if (noPicture.length && !(skipped.has('pictures') && noPicture.length < shots.length))
    return {
      step: 'pictures',
      ready: shots.length - noPicture.length,
      total: shots.length,
      busy: noPicture.some((shot) => isBusy(shot.image)),
      failure: noPicture.map((shot) => failed(shot.image)).find(Boolean),
    }
  const drawn = shots.filter((shot) => shot.imageId || shot.videoId)
  const noVideo = drawn.filter((shot) => !shot.videoId)
  if (noVideo.length && !(skipped.has('videos') && noVideo.length < drawn.length))
    return {
      step: 'videos',
      ready: drawn.length - noVideo.length,
      total: drawn.length,
      busy: noVideo.some((shot) => isBusy(shot.video)),
      failure: noVideo.map((shot) => failed(shot.video)).find(Boolean),
    }
  const moving = shots.filter((shot) => shot.videoId)
  const silent = missingVoices(moving)
  if (silent.length && usable(catalog, 'plein/speech') && !skipped.has('voices')) {
    const all = moving.flatMap((shot) => shot.voices).filter((voice) => voice.needed)
    return {
      step: 'voices',
      ready: all.length - silent.length,
      total: all.length,
      busy: silent.some((voice) => isBusy(voice.node)),
      failure: silent.map((voice) => failed(voice.node)).find(Boolean),
    }
  }
  const sequence = sequencesOf(engine)[0]
  const film = sequence && currentResult(sequence)
  const filmId = film?.value.type === 'video' ? film.value.assetId : undefined
  // 片子做好之后不再催着加配乐，用户可能就是不想要
  const music = sequence && musicOf(engine, sequence.id)
  if (!filmId && !music?.assetId && usable(catalog, 'plein/music') && !skipped.has('music'))
    return {
      step: 'music',
      ready: 0,
      total: 1,
      busy: !!music?.busy,
      failure: music?.error ? { text: music.error, settings: false } : undefined,
    }
  const newest = Math.max(
    0,
    ...moving.map((shot) => shotResult(shot.video, 'video')?.at || 0),
    // 重配过的台词也要进片子
    ...moving
      .flatMap((shot) => shot.voices)
      .map((voice) => (voice.needed && voice.node && currentResult(voice.node)?.at) || 0),
  )
  if (!film || !filmId || film.at < newest || isBusy(sequence))
    return { step: 'film', ready: 0, total: 1, busy: isBusy(sequence), failure: failed(sequence) }
  return { step: 'done', ready: 1, total: 1, busy: false, filmId }
}

const storyPrompt = (idea: Idea, known: readonly { name: string; description: string }[]) => {
  const world = visualText(
    designSubset(idea.creativeDefaults ?? {}, ['era', 'wardrobe', 'timeOfDay', 'weather']),
    false,
  )
  return `把下面的想法写成一部 ${idea.shotCount} 个镜头左右的短片剧本。

想法：${idea.text}
${world ? `\n创作设定（已有主体的外观优先）：${world}\n` : ''}
${known.length ? `\n已有角色、场景和道具（名字和外观照此写，不要改动）：\n${known.map((item) => `- ${item.name}${item.description && `：${item.description}`}`).join('\n')}\n` : ''}
要求：
- 第一行是片名，用 # 开头
- 接着用一段话介绍每个人物，每人一行，写清年龄、长相、发型和衣服，像“小满，八岁，短发，黄色雨衣”。不要用冒号
- 然后按先后顺序写正文，每段只写一个看得见的画面
- 有人说话时单独一行，写成“人物：说的话”，每句不超过 20 个字
- 开头就要让人想看下去，中间有一次变化，结尾有个交代
- 人物不超过 3 个，地点不超过 3 个
- 只输出剧本，不要解释`
}

/** 记下想法，建一份空剧本；之后由自动流程把它写出来。 */
export function plantIdea(engine: Engine, idea: Idea, settings: FilmSettings = {}) {
  const rect = engine.camera.viewRect
  const base = scriptDocument()
  const id = placeElement(
    engine,
    {
      ...base,
      params: {
        ...base.params,
        [IDEA]: idea,
        [FILM_SETTINGS]: settings,
        // 故事页右侧看到的就是这几项，拆镜头前还可以改
        [SPLIT]: {
          aspectRatio: idea.aspectRatio,
          shotCount: idea.shotCount,
          visualStyle: idea.look,
          ...(idea.styleImages?.length ? { styleImages: idea.styleImages } : {}),
          ...(idea.creativeDefaults && { creativeDefaults: idea.creativeDefaults }),
          ...(idea.defaultDuration && { defaultDuration: idea.defaultDuration }),
        },
      },
    },
    { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 },
  )
  engine.selection.clear()
  engine.doc.flush()
  return id
}

export const ideaOf = (engine: Engine) =>
  scriptsOf(engine)
    .map((script) => script.params?.[IDEA] as Idea | undefined)
    .find(Boolean)

/** 故事还没生成出来时改创意，再次生成按新的来 */
export function updateIdea(engine: Engine, text: string) {
  const { doc } = engine
  const script = scriptsOf(engine)[0]
  const idea = script?.params?.[IDEA] as Idea | undefined
  if (!script || !idea || !text.trim() || doc.readOnly) return
  const next = { ...idea, text: text.trim() }
  const draft = draftOf(engine, script.id)
  doc.undo.stopCapturing()
  doc.ydoc.transact(() => {
    setParams(doc, script.id, { [IDEA]: next })
    if (!draft) return
    const prompt = String(draft.params?.prompt ?? '')
    setParams(doc, draft.id, {
      prompt: prompt.includes(idea.text)
        ? prompt.replace(idea.text, () => next.text)
        : storyPrompt(next, []),
    })
  }, doc.origin)
  doc.flush()
  doc.undo.stopCapturing()
}

/** 写好的故事放进剧本。只填空的，用户自己动过笔就不覆盖。 */
function collectStory(engine: Engine) {
  const script = scriptsOf(engine)[0]
  if (!script || script.text?.trim()) return false
  const draft = draftOf(engine, script.id)
  const result = draft && currentResult(draft)
  const value = result?.value
  if (value?.type !== 'text' || !value.text.trim()) return false
  // 放过一次的不再放：用户可能是有意清空
  if (script.params?.[STORY] === result!.id || engine.doc.readOnly) return false
  setText(engine.doc, script.id, value.text.trim())
  setParams(engine.doc, script.id, { [STORY]: result!.id })
  engine.doc.flush()
  return true
}

async function writeStory(engine: Engine, catalog: Catalog | null) {
  const script = scriptsOf(engine)[0]
  const idea = ideaOf(engine)
  const info = findNode(catalog, 'plein/llm')
  const rect = script && engine.doc.worldRect(script.id)
  if (!script || !idea || !info || !rect) return false
  let id = draftOf(engine, script.id)?.id
  if (!id) {
    const known = await savedInStory(engine, idea.text)
    const base = nodeElement(info)
    id = createElement(engine.doc, {
      ...base,
      x: Math.round(rect.x - base.w - 96),
      y: Math.round(rect.y),
      name: '想法',
      params: { ...base.params, prompt: storyPrompt(idea, known), [DRAFT]: script.id },
    })
    engine.doc.flush()
  }
  return runById(engine, id)
}

/** 开始做某一步。返回 false 表示没能开始，原因已经提示。 */
async function perform(
  engine: Engine,
  step: Step,
  boards: readonly StudioBoard[],
  subjects: readonly StudioSubject[],
  ask: boolean,
): Promise<boolean> {
  const catalog = useCatalog.getState().catalog
  const shots = boards.flatMap((board) => board.shots)
  const script = scriptsOf(engine)[0]
  const idea = ideaOf(engine)
  if (step === 'write') return writeStory(engine, catalog)
  if (step === 'split')
    return (
      !!script &&
      !!(await splitScript(
        engine,
        script.id,
        connectedBoard(engine.doc, script.id)
          ? {} // 拆过没成功：要求已经记在分镜上，用户可能又改过
          : { aspectRatio: lastAspect(), ...splitWishes(script) },
      ))
    )
  if (step === 'cast') {
    const waiting = undrawn(subjects).filter((one) => !one.running)
    // 本项目存过的主体直接沿用，不重新生成
    const people = await reuseSaved(engine, waiting)
    if (useCanvas.getState().engine !== engine) return false
    const { items, projectId } = useLibrary.getState()
    const elsewhere = people.filter((one) => savedMatches(items, projectId, one).length)
    if (
      ask &&
      people.length &&
      !(await confirmDialog({
        title: `生成 ${people.length} 张主体图`,
        message: `将为 ${people.map((one) => one.name).join('、')} 各生成一张参考图，用于保持各镜头形象一致。共调用模型 ${people.length} 次。${
          elsewhere.length
            ? `\n资产库中已有同名的${elsewhere.map((one) => `「${one.name}」`).join('')}，如需沿用，请先在「主体」页选用。`
            : ''
        }`,
        confirmLabel: '开始生成',
      }))
    )
      return false
    return drawSubjects(engine, people)
  }
  if (step === 'pictures')
    return generateShots(
      engine,
      'image',
      byBoard(shots.filter((shot) => !shot.imageId && !shot.videoId)),
      { reuseExisting: true, ask },
    )
  if (step === 'videos')
    return generateShots(
      engine,
      'video',
      byBoard(shots.filter((shot) => shot.imageId && !shot.videoId)),
      { reuseExisting: true, ask },
    )
  if (step === 'voices') {
    await generateVoices(
      engine,
      boards.map((board) => ({ ...board, shots: board.shots.filter((shot) => shot.videoId) })),
      { ask: false },
    )
    return true
  }
  const sequence = syncFilm(engine, boards, { readyOnly: step === 'film' })
  if (!sequence) return false
  if (step === 'music') {
    const seconds = shots.reduce((sum, shot) => sum + shot.shot.duration, 0)
    const about = idea?.text ?? script?.text?.trim().slice(0, 200) ?? ''
    const style = engine.doc.get(sequence)?.params?.studioMusic
    await generateMusic(
      engine,
      sequence,
      [style, `短片配乐，纯音乐，没有人声。故事：${about}`].filter(Boolean).join('\n'),
      seconds,
    )
    return true
  }
  return runById(engine, sequence)
}

interface GuideStore {
  /** 正在自动往下做的画布；只在本次打开期间有效，重开后要用户再点一次，不会自己花钱 */
  active: string | null
  /** 失败原因、跳过的步骤属于哪张画布；换画布后不带过去 */
  owner: string | null
  /** 做到哪一步之前停下 */
  until: 'cast' | 'videos' | 'done'
  /** 已经发起、还在等结果的那一步 */
  launched: Step | null
  error: Failure | null
  skipped: ReadonlySet<Step>
  starting: boolean
}

const IDLE: GuideStore = {
  active: null,
  owner: null,
  until: 'videos',
  launched: null,
  error: null,
  skipped: new Set(),
  starting: false,
}
export const useGuide = create<GuideStore>(() => IDLE)

/** 配音和配乐没成不挡着出片 */
const OPTIONAL: readonly Step[] = ['voices', 'music']

async function launch(
  engine: Engine,
  step: Step,
  boards: readonly StudioBoard[],
  subjects: readonly StudioSubject[],
  ask: boolean,
  onCancel?: () => void,
) {
  if (useGuide.getState().starting) return
  useGuide.setState({ starting: true, launched: step, error: null })
  const { notice: before, canvasId: owner } = useCanvas.getState()
  const ok = await perform(engine, step, boards, subjects, ask).catch(() => false)
  const canvas = useCanvas.getState()
  if (canvas.engine !== engine) {
    // 已经换到别的画布时，那边的进度不受影响
    if (useGuide.getState().owner === owner) useGuide.setState(IDLE)
    return
  }
  if (ok) return useGuide.setState({ starting: false })
  const reason = canvas.notice !== before ? canvas.notice : null
  onCancel?.()
  // 没有新的提示就是用户自己点了取消
  useGuide.setState({
    starting: false,
    active: null,
    launched: null,
    error: reason ? { text: reason, settings: false } : null,
  })
}

/** 点一下大按钮：做这一步，并接着往下做到该停的地方。 */
export function goOn(
  engine: Engine,
  progress: Progress,
  boards: readonly StudioBoard[],
  subjects: readonly StudioSubject[],
  { ask = true, onCancel }: { ask?: boolean; onCancel?: () => void } = {},
) {
  const early = ['write', 'split', 'cast', 'pictures'].includes(progress.step)
  const { canvasId } = useCanvas.getState()
  useGuide.setState({
    active: canvasId,
    owner: canvasId,
    // 自己写的剧本，分好镜头先停下来让人核对
    until: !early ? 'done' : progress.step === 'split' && !ideaOf(engine) ? 'cast' : 'videos',
    error: null,
  })
  if (!progress.busy) void launch(engine, progress.step, boards, subjects, ask, onCancel)
}

/** 有几个怎么都做不出来时，先不管它们。 */
export function skipStep(step: Step) {
  useGuide.setState((state) => ({
    active: useCanvas.getState().canvasId,
    skipped: new Set([...state.skipped, step]),
    launched: null,
    error: null,
  }))
}

export const pauseGuide = () => useGuide.setState({ active: null, launched: null, error: null })

/**
 * 文档每变一次就看一眼：这一步做完了就做下一步；停住不动又没做完，就是失败了。
 * 结果从服务端同步回来要一点时间，所以停稳几秒才下结论。返回清理函数。
 */
export function advance(
  engine: Engine,
  progress: Progress | null,
  boards: readonly StudioBoard[],
  subjects: readonly StudioSubject[],
): (() => void) | undefined {
  const guide = useGuide.getState()
  const canvasId = useCanvas.getState().canvasId
  if (guide.owner !== canvasId) {
    useGuide.setState({ ...IDLE, owner: canvasId })
    return
  }
  // 中途停下或重新打开后，写好的故事照样放进剧本，不用再生成一次
  if (progress?.step === 'write' && !progress.busy && !guide.starting && collectStory(engine))
    return
  if (!progress || !guide.active || guide.starting) return
  if (progress.busy) return
  const shots = boards.reduce((n, board) => n + board.shots.length, 0)
  const stop =
    progress.step === 'done' ||
    (guide.until === 'videos' && progress.step === 'videos') ||
    (guide.until === 'cast' && shots > 0)
  if (stop) {
    pauseGuide()
    return
  }
  if (guide.launched !== progress.step) {
    // 稍等一下再开始，让上一步的结果都落定
    const timer = setTimeout(() => void launch(engine, progress.step, boards, subjects, false), 600)
    return () => clearTimeout(timer)
  }
  const timer = setTimeout(() => {
    if (OPTIONAL.includes(progress.step)) return skipStep(progress.step)
    useGuide.setState({
      active: null,
      launched: null,
      error: progress.failure ?? { text: '等待超时，未收到结果', settings: false },
    })
  }, 8000)
  return () => clearTimeout(timer)
}
