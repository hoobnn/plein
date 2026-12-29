import { defineNode } from '@plein/plugin-sdk'
import { z } from 'zod'
import { type VoiceRef, voiceOf } from './refs'
import {
  DIRECTION_KEYS,
  DirectionImages,
  PLAN_IMAGE_KEYS,
  type PlanImageKey,
  type PlanImages,
  PresetImages,
} from './presetImages'
import {
  BUNDLE_KEYS,
  CreativeDesign,
  type DesignKey,
  designSubset,
  mergeDesign,
  SCENE_KEYS,
} from './creativeControls'
import { CAMERA_PARTS, type CameraParts, composeCamera, parseCamera } from './cinematography'
import {
  normalizeDialogue,
  reconcileDialogue,
  ShotAssetBinding,
  ShotDialogue,
} from './storyIdentity'

export const SHOT_SIZES = ['远景', '全景', '中景', '近景', '特写'] as const

/** 一段视频内部的一个分段：从上一段切过来，占用一部分时长 */
export const ShotCut = z.object({
  /** 占多少秒；镜头总时长变化时按比例缩放 */
  seconds: z.number().min(0.5).max(30),
  shotSize: z.enum(SHOT_SIZES).optional(),
  cameraMotion: z.string().optional(),
  motionImages: PresetImages.optional(),
  /** 这一段的画面与动作 */
  text: z.string().default(''),
})
export type ShotCut = z.infer<typeof ShotCut>

/** 一行分镜。id 稳定，重新生成按镜号对齐 */
export const Shot = z.object({
  id: z.string(),
  no: z.number().int(),
  duration: z.number().min(1).max(30).default(5),
  shotSize: z.enum(SHOT_SIZES).default('中景'),
  /** 画面描述 */
  description: z.string().default(''),
  /** 出场的资产卡名字（角色、场景、道具），展开时作为 @ 引用 */
  characters: z
    .array(z.string())
    .default([])
    .describe('这个镜头出场的角色、所在场景、画面里的关键道具的名字'),
  assetBindings: z.record(z.string(), ShotAssetBinding).optional(),
  emotion: z.string().default(''),
  lighting: z.string().default(''),
  sfx: z.string().default(''),
  dialogue: z.array(ShotDialogue).default([]),
  /** 分镜图提示词 */
  imagePrompt: z.string().default(''),
  /** 视频运动提示词 */
  motionPrompt: z.string().default(''),
  /** 每镜独立的运镜意图，只合入视频提示词。 */
  cameraMotion: z.string().optional(),
  /** 机位角度：平视、仰拍、俯拍、过肩等，画面和视频都用 */
  cameraAngle: z.string().optional(),
  /** 摄影机：机身、镜头、焦距、光圈；只由用户选，拆镜头时不填 */
  camera: z.string().optional(),
  /** 配色；同上 */
  palette: z.string().optional(),
  /** 选用时的镜头设定参考图，按字段独立维护。 */
  directionImages: DirectionImages.optional(),
  creative: CreativeDesign.optional(),
  /** 一段视频内依次切换的几个分段；不填就是一个连续镜头。只合入视频提示词 */
  cuts: z.array(ShotCut).max(12).optional(),
  /** 用户手改过：重新生成时不覆盖 */
  edited: z.boolean().optional(),
})
export type Shot = z.infer<typeof Shot>

/** 镜头里提到的人物、场景、道具各是什么、长什么样；拆镜头时由模型一并给出 */
export const ShotSubject = z.object({
  name: z.string().describe('与镜头 characters 里的写法完全一致'),
  kind: z
    .enum(['character', 'scene', 'prop'])
    .describe('character 人物或有戏份的动物；scene 地点；prop 物品'),
  description: z
    .string()
    .default('')
    .describe(
      '只写外观：人物写年龄、长相、发型、服装；场景写空间结构、陈设、材质，不写时间和天气；道具写形状、颜色、材质',
    ),
})
export type ShotSubject = z.infer<typeof ShotSubject>

/** 交给模型的结构：不含 id 和 edited，由宿主补上 */
export const ShotDraft = Shot.omit({
  id: true,
  edited: true,
  assetBindings: true,
  directionImages: true,
  creative: true,
  camera: true,
  palette: true,
  cuts: true,
}).extend({
  dialogue: z.array(ShotDialogue.omit({ id: true, speaker: true })).default([]),
})
export const StoryboardDraft = z.object({
  subjects: z.array(ShotSubject).default([]).describe('全片出现的人物、场景和关键道具'),
  shots: z.array(ShotDraft),
})

const model = () => z.string().default('').meta({ title: '模型', widget: 'model' })

/** 分镜：剧本 → 结构化分镜表；表格可编辑，可展开成每个镜头一组节点 */
export const STORYBOARD_TYPE = 'plein/storyboard'

export const storyboardNode = defineNode({
  type: STORYBOARD_TYPE,
  version: 1,
  title: '分镜',
  description: '把剧本拆成分镜表（景别、画面、出场角色、台词、提示词），可展开成镜头节点',
  category: 'story',
  capability: 'text.chat',
  inputs: [{ id: 'script', label: '剧本', type: 'text', multiple: true, required: true }],
  outputs: [{ id: 'shots', label: '分镜', type: 'json' }],
  params: z.object({
    model: model(),
    prompt: z.string().default('').meta({
      title: '要求',
      widget: 'textarea',
      placeholder: '补充要求，如：竖屏短剧节奏，每镜 3–5 秒',
    }),
    shotCount: z.number().int().min(1).max(30).default(8).meta({ title: '镜头数' }),
    visualStyle: z.string().optional().meta({ title: '全局视觉风格', widget: 'hidden' }),
    styleImages: PresetImages.optional().meta({ title: '画风参考图', widget: 'hidden' }),
    creativeDefaults: CreativeDesign.optional().meta({ title: '新镜头预设', widget: 'hidden' }),
    defaultDuration: z
      .number()
      .int()
      .min(1)
      .max(30)
      .optional()
      .meta({ title: '新镜头时长', widget: 'hidden' }),
    /** 画风单独存放，生成时再附加到每一镜；早先拆的分镜把画风写进了提示词，没有这个标记 */
    styleApart: z.boolean().optional().meta({ title: '画风独立存放', widget: 'hidden' }),
    subjects: z.array(ShotSubject).optional().meta({ title: '出场清单', widget: 'hidden' }),
    /** 剧本里提到、已经定好外观的主体；拆分时沿用，不另编一套 */
    knownSubjects: z.array(ShotSubject).optional().meta({ title: '已有主体', widget: 'hidden' }),
    /** 全片画幅：新镜头的画面和视频都按它生成 */
    aspectRatio: z.enum(['9:16', '16:9']).optional().meta({ title: '画幅', widget: 'hidden' }),
    shots: z.array(Shot).default([]).meta({ title: '分镜表', widget: 'hidden' }),
  }),
  applyOutputs(params, outputs) {
    const value = outputs.shots?.[0]?.value as { shots?: unknown } | undefined
    const drafts = StoryboardDraft.safeParse(value)
    if (!drafts.success) return undefined
    return {
      shots: mergeShots(params.shots, drafts.data.shots).map((shot) =>
        shot.edited ? shot : designShot(shot, params.creativeDefaults, params.defaultDuration),
      ),
      subjects: drafts.data.subjects,
      styleApart: true,
    }
  },
})

let seq = 0
export const newShotId = () =>
  `shot_${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`

/* ------------------------------------------------------------------ *
 * 展开计划：版本、快照、差异与同步（roadmap E1「分镜计划与更新」）
 *
 * 分镜表是镜头计划的事实来源，但展开出来的节点有自己的参数、用户也会手改。
 * 所以展开时在节点的 source 上存一份快照，表格改动后靠它区分两件事：
 * 「计划变了」和「用户在节点上改过」——前者可以同步，后者默认保留。
 * ------------------------------------------------------------------ */

/** 每个镜头的生成阶段；音效独立于视频和配音执行。 */
export const SHOT_ROLES = ['image', 'video', 'speech', 'sfx'] as const
export type ShotRole = (typeof SHOT_ROLES)[number]

/** 每种角色从分镜取哪些节点参数：同步与差异只看这几个键，节点自己的模型、种子等不动 */
export const PLAN_PARAMS: Record<ShotRole, readonly string[]> = {
  image: ['prompt', 'planImages', 'creative'],
  video: ['prompt', 'duration', 'planImages', 'creative'],
  speech: ['text', 'voice', 'instruction', 'speed', 'creative'],
  sfx: ['prompt', 'duration'],
}

/** 没写说话人，或说话人是旁白这类画外声音：画面里没有人开口 */
export const isNarration = (character: string) =>
  !character.trim() || /^(旁白|画外音|解说|独白|内心独白|OS|VO)$/i.test(character.trim())

/** 画面里的人说的话写进视频提示词，人物才会开口、口型才对得上 */
const spokenPrompt = (shot: Shot) =>
  shot.dialogue
    .filter((line) => line.line.trim() && !isNarration(line.character))
    .map((line) => `${line.character.trim()}说：“${line.line.trim()}”`)
    .join('；')

const tenth = (value: number) => Math.round(value * 10) / 10

/** 各分段的起止时间，按比例铺满镜头时长；少于两段时为空 */
export function cutTimes(shot: Pick<Shot, 'duration' | 'cuts'>, duration = shot.duration) {
  const cuts = shot.cuts ?? []
  if (cuts.length < 2) return []
  const total = cuts.reduce((sum, cut) => sum + cut.seconds, 0)
  let at = 0
  return cuts.map((cut) => {
    const from = at
    at += cut.seconds
    return { cut, from: tenth((from / total) * duration), to: tenth((at / total) * duration) }
  })
}

/** 分段写成带时间的分镜说明；一段内容都没写时不附加 */
function cutsPrompt(shot: Shot, duration: number) {
  // 提交的是整秒；只差零头时保留写好的切换点，由最后一段补齐
  const times = cutTimes(shot, Math.abs(duration - shot.duration) < 1 ? shot.duration : duration)
  const last = times.at(-1)
  if (last && last.from < duration) last.to = duration
  if (!times.some(({ cut }) => cut.text.trim() || cut.shotSize || cut.cameraMotion?.trim()))
    return ''
  const lines = times.map(({ cut, from, to }, i) => {
    const look = [cut.shotSize, cut.cameraMotion?.trim()].filter(Boolean).join('，')
    const body = [look, cut.text.trim()].filter(Boolean).join('：')
    return `${i ? '切镜，' : ''}${from}–${to} 秒${body ? `，${body}` : ''}`
  })
  return `本段视频共 ${times.length} 个分镜，按时间依次切换：${lines.join('；')}。`
}

/** 推导某个角色的节点按当前分镜该有的参数值。资产 @ 引用和音色要找画布上的卡片，由调用方给出 */
export function planParams(
  shot: Shot,
  role: ShotRole,
  ctx: {
    mentions?: string
    line?: number
    voice?: VoiceRef | string
    style?: string
    styleImages?: string[]
  } = {},
): Record<string, unknown> {
  if (role === 'speech') {
    const line = shot.dialogue[ctx.line ?? 0]
    // 音色连平台一起写进节点：展开出来的配音节点也要受「跨平台不复用音色」约束，
    // 只写 voiceId 的话换模型后无从判断这个音色属于哪一家
    const voice =
      ctx.voice === undefined
        ? ''
        : typeof ctx.voice === 'string'
          ? voiceOf({ voice: ctx.voice })
          : ctx.voice
    const speech = shot.creative?.speech
    return {
      text: line?.line ?? '',
      voice,
      instruction: speech?.template ?? shot.emotion.trim(),
      ...(speech?.speech && { speed: speech.speech.speed, creative: { speech } }),
    }
  }
  if (role === 'sfx') return { prompt: shot.sfx, duration: shot.duration }
  const seconds = Math.max(1, Math.min(30, Math.round(shot.duration)))
  const cuts = role === 'video' ? cutsPrompt(shot, seconds) : ''
  const direction = [
    // 分段各有自己的景别和运镜，整段的不再写，免得互相矛盾
    !cuts && shot.shotSize && `景别：${shot.shotSize}`,
    shot.cameraAngle?.trim() && `机位：${shot.cameraAngle.trim()}`,
    shot.camera?.trim() && `摄影：${shot.camera.trim()}`,
    shot.lighting.trim() && `光影：${shot.lighting.trim()}`,
    shot.palette?.trim() && `配色：${shot.palette.trim()}`,
    shot.emotion.trim() && `情绪：${shot.emotion.trim()}`,
  ]
    .filter(Boolean)
    .join('；')
  const style = ctx.style?.trim()
  const images: PlanImages = {}
  if (ctx.styleImages?.length) images.style = ctx.styleImages
  for (const key of DIRECTION_KEYS) {
    if (key === 'cameraMotion' && (role !== 'video' || cuts)) continue
    const ids = shot.directionImages?.[key]
    if (ids?.length) images[key] = ids
  }
  if (cuts) {
    const frames = shot.cuts?.flatMap((cut) => cut.motionImages ?? [])
    if (frames?.length) images.cameraMotion = [...new Set(frames)]
  }
  const visual = designSubset(shot.creative ?? {}, [...SCENE_KEYS, 'bundle'])
  const refs = {
    ...(Object.keys(images).length && { planImages: images }),
    ...(Object.keys(visual).length && { creative: visual }),
  }
  const look = (text: string) => (style && !text.includes(style) ? `画风：${style}` : '')
  if (role === 'image') {
    return {
      ...refs,
      prompt: [
        ctx.mentions && !(shot.imagePrompt || shot.description).includes(ctx.mentions)
          ? ctx.mentions
          : '',
        shot.imagePrompt || shot.description,
        (shot.imagePrompt || shot.description).includes(direction) ? '' : direction,
        look(shot.imagePrompt || shot.description),
      ]
        .filter(Boolean)
        .join(' '),
    }
  }
  return {
    ...refs,
    prompt: [
      shot.motionPrompt || shot.description,
      direction,
      !cuts && shot.cameraMotion?.trim() && `运镜：${shot.cameraMotion.trim()}`,
      cuts,
      look(shot.motionPrompt || shot.description),
      spokenPrompt(shot),
    ]
      .filter(Boolean)
      .filter(
        (part, i, all) =>
          !all.slice(0, i).some((previous) => String(previous).includes(String(part))),
      )
      .join(' '),
    duration: seconds,
  }
}

/** 展开时写在节点 source 上的计划快照：当时的分镜版本 + 真正写进节点的参数值 */
export const ShotPlan = z.object({
  version: z.string(),
  params: z.record(z.string(), z.unknown()),
  /** 上次确认时的计划值，和节点现状分别保存，避免其他字段变化时重复提示。 */
  accepted: z.record(z.string(), z.unknown()).optional(),
  /** 用户接管的字段：这些键不再被「同步未改字段」覆盖，直到重新展开该镜头 */
  keep: z.array(z.string()).default([]),
})
export type ShotPlan = z.infer<typeof ShotPlan>

/**
 * 分镜表的版本号：内容哈希。表格一改就变，不依赖谁来记得 +1
 * （表格编辑、模型重新生成、协作者改写都会经过这里）。
 */
export function planVersion(shots: Shot[]): string {
  // 按固定字段顺序序列化，避免 Yjs 往返后键序不同导致版本乱跳
  const text = JSON.stringify(
    shots.map((s) => [
      s.id,
      s.no,
      s.duration,
      s.shotSize,
      s.description,
      s.characters,
      Object.entries(s.assetBindings ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, binding]) => [name, binding.elementId ?? '', binding.libraryId ?? '']),
      s.emotion,
      s.lighting,
      s.sfx,
      s.dialogue.map((d) => [
        d.id ?? '',
        d.character,
        d.line,
        d.speaker?.elementId ?? '',
        d.speaker?.libraryId ?? '',
      ]),
      s.imagePrompt,
      s.motionPrompt,
      s.edited ?? false,
      ...(s.cameraMotion ? [s.cameraMotion] : []),
      ...(s.cameraAngle ? [`角度:${s.cameraAngle}`] : []),
      ...(s.camera ? [`摄影:${s.camera}`] : []),
      ...(s.palette ? [`配色:${s.palette}`] : []),
      ...(s.directionImages ? [DIRECTION_KEYS.map((key) => s.directionImages?.[key] ?? [])] : []),
      ...(s.creative ? [s.creative] : []),
      ...(s.cuts?.length
        ? [
            s.cuts.map((c) => [
              c.seconds,
              c.shotSize ?? '',
              c.cameraMotion ?? '',
              c.text,
              ...(c.motionImages ?? []),
            ]),
          ]
        : []),
    ]),
  )
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `v${(h >>> 0).toString(36)}`
}

/** 参数比较：未设置与空串视为同一个值，老文档和迁移过的节点会缺字段 */
const same = (a: unknown, b: unknown) => {
  const norm = (v: unknown) => (v === undefined || v === null || v === '' ? '' : v)
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b))
}

/** 一个参数上的差异：计划值、节点现值，以及「谁变了」 */
export interface PlanDiff {
  /** 节点参数键，如 prompt / duration / text / voice */
  key: string
  /** 展开时写进节点的计划值 */
  expanded: unknown
  /** 计划现在推导出的值 */
  wanted: unknown
  /** 节点里现在的值 */
  actual: unknown
  /** 计划改过，节点还是展开时的值 */
  stale: boolean
  /** 用户在节点上手改过（或已选择保留覆盖）：同步时不碰它 */
  overridden: boolean
  /** 节点展开时还没有快照（升级前展开的）：分不清手改与否，差异面板要说明 */
  legacy: boolean
}

/** 比对用的上下文：节点上的快照、当前分镜版本、计划推导值、节点现值 */
export interface PlanContext {
  /** 展开时记下的快照，老节点没有 */
  plan?: ShotPlan
  /** 当前分镜表的版本（planVersion） */
  version: string
  /** 按当前分镜推导出的值 */
  wanted: Record<string, unknown>
  /** 节点里现在的值 */
  actual: Record<string, unknown>
}

// 逐项比对，用户在节点里移除构图参考图后，分镜的天气等其他设定仍能同步。
const designFields = new Map<string, DesignKey>(
  ([...BUNDLE_KEYS, 'bundle'] as const).map((key) => ['creative.' + key, key]),
)

const imageFields = new Map<string, PlanImageKey>(
  PLAN_IMAGE_KEYS.map((key) => ['planImages.' + key, key]),
)

function planValue(params: Record<string, unknown> | undefined, field: string) {
  const image = imageFields.get(field)
  if (image) return (params?.planImages as PlanImages | undefined)?.[image]
  const key = designFields.get(field)
  return key ? (params?.creative as CreativeDesign | undefined)?.[key] : params?.[field]
}

/**
 * 某个角色的节点与当前分镜逐个参数比对；只有该角色关心的参数参与。
 * - 快照版本与当前版本一致：这一版的差异已经确认过，不再重复提示；
 * - keep 里的字段是用户接管的，计划再动也只提示不覆盖（手改不丢）；
 * - 没有快照的老节点分不清手改与否，当成未手改，差异面板会标出来。
 */
export function diffPlan(role: ShotRole, ctx: PlanContext): PlanDiff[] {
  const { plan, version, wanted, actual } = ctx
  const settled = plan?.version === version
  const keep = plan?.keep ?? []
  const legacy = !plan
  return PLAN_PARAMS[role]
    .filter(
      (key) =>
        !['planImages', 'creative', 'speed'].includes(key) ||
        wanted[key] !== undefined ||
        (actual[key] !== undefined && (key !== 'speed' || actual[key] !== 1)) ||
        plan?.params[key] ||
        plan?.accepted?.[key],
    )
    .flatMap((key) => {
      if (key !== 'creative' && key !== 'planImages') return [key]
      // 旧快照只记录了用户接管整组图片，无法推断具体改了哪项，继续保护整组。
      if (key === 'planImages' && keep.includes(key)) return [key]
      const fields = key === 'creative' ? designFields : imageFields
      const sources = [plan?.params, plan?.accepted, wanted, actual]
      return [...fields.keys()].filter((field) =>
        sources.some((params) => planValue(params, field) !== undefined),
      )
    })
    .map((key) => {
      const expanded = key === 'speed' ? (plan?.params.speed ?? 1) : planValue(plan?.params, key)
      const target = key === 'speed' ? (wanted.speed ?? 1) : planValue(wanted, key)
      const current = key === 'speed' ? (actual.speed ?? 1) : planValue(actual, key)
      const changed = plan?.accepted
        ? !same(planValue(plan.accepted, key), planValue(wanted, key))
        : !settled
      return {
        key,
        expanded,
        wanted: target,
        actual: current,
        stale: changed && (plan?.accepted ? true : !same(expanded, target)),
        // 没有快照的老节点分不清是不是手改过，按未手改处理（同步前会先展示差异）
        overridden: changed && (keep.includes(key) || (!legacy && !same(expanded, current))),
        legacy,
      }
    })
}

/** 同步的两种选择 */
export type SyncMode = 'unmodified' | 'keep-overrides'

export interface PlanSync {
  /** 要写进节点的参数补丁，为空表示这次不动节点 */
  params: Record<string, unknown>
  /** 同步后的快照：确认过的差异推进到当前版本，剩下的下次还会报 */
  plan: ShotPlan
}

/**
 * 合并出「写进节点的参数补丁」与「同步后的快照」。
 * unmodified：只同步用户没在节点上动过的字段，动过的保留用户值并记进 keep，
 * 之后计划再动这个字段也不会覆盖它（手改不丢）；
 * keep-overrides：一个字段都不覆盖，把节点现状固化成新基线
 * （确认过差异，这版先按现状出图，不再反复提示）。
 */
export function syncPlan(role: ShotRole, mode: SyncMode, ctx: PlanContext): PlanSync {
  const params: Record<string, unknown> = {}
  const snapshot: Record<string, unknown> = {}
  const keep = new Set(ctx.plan?.keep ?? [])
  const design = { ...(ctx.actual.creative as CreativeDesign | undefined) }
  let designChanged = false
  const images = { ...(ctx.actual.planImages as PlanImages | undefined) }
  let imagesChanged = false
  for (const d of diffPlan(role, ctx)) {
    const modified = !!ctx.plan && (keep.has(d.key) || !same(d.expanded, d.actual))
    const write = mode === 'unmodified' && d.stale && !modified && !same(d.wanted, d.actual)
    if (modified) keep.add(d.key)
    const image = imageFields.get(d.key)
    if (image) {
      if (write) {
        imagesChanged = true
        if (d.wanted === undefined) delete images[image]
        else images[image] = d.wanted as string[]
      }
      continue
    }
    const key = designFields.get(d.key)
    if (key) {
      if (write) {
        designChanged = true
        if (d.wanted === undefined) delete design[key]
        else design[key] = d.wanted as CreativeDesign[DesignKey]
      }
      continue
    }
    if (write) params[d.key] = d.wanted
    // 节点上没设过的字段按计划记，快照里不留 undefined（Yjs 里也会被当成删除）
    snapshot[d.key] = write ? d.wanted : (d.actual ?? d.expanded ?? d.wanted)
  }
  if (Object.keys(images).length) snapshot.planImages = images
  if (imagesChanged) params.planImages = snapshot.planImages
  if (Object.keys(design).length) snapshot.creative = design
  if (designChanged) params.creative = snapshot.creative
  const accepted = Object.fromEntries(
    PLAN_PARAMS[role]
      .filter((key) => ctx.wanted[key] !== undefined)
      .map((key) => [key, ctx.wanted[key]]),
  )
  return { params, plan: { version: ctx.version, params: snapshot, accepted, keep: [...keep] } }
}

/** 一个已展开的配音节点：记下的台词序号和展开 / 上次同步时的台词 */
export interface SpokenNode {
  id: string
  line: number
  text: string
  dialogueId?: string
}

/**
 * 新配音节点只按 dialogueId 对应。没有 id 的旧数据兼容路径：
 * 1. 先按内容对：节点记下的台词还在，就跟着它走（同文多句时取离原序号最近的）；
 * 2. 再按原序号对：原位置的台词没被别的节点认领，当成原地改了字；
 * 3. 都对不上说明那句台词删了，返回 undefined，节点留着但不再参与同步。
 * 这是启发式：删一句的同时又改了相邻一句，可能对错，差异面板会把出入列出来给用户看。
 */
export function matchLines(
  nodes: readonly SpokenNode[],
  dialogue: Shot['dialogue'],
): Map<string, number | undefined> {
  const out = new Map<string, number | undefined>()
  const claimed = new Set<number>()
  const spoken = (i: number) => (dialogue[i]?.line.trim() ?? '') !== ''
  const ordered = [...nodes].sort((a, b) => a.line - b.line)
  // 新节点只按稳定 id 对应；原台词删除时不能回退认领另一句。
  for (const n of ordered) {
    if (!n.dialogueId || !dialogue.some((d) => d.id)) continue
    const at = dialogue.findIndex((d, i) => d.id === n.dialogueId && spoken(i) && !claimed.has(i))
    if (at >= 0) claimed.add(at)
    out.set(n.id, at >= 0 ? at : undefined)
  }
  for (const n of ordered) {
    if (out.has(n.id)) continue
    const text = n.text.trim()
    if (!text) continue
    let best: number | undefined
    dialogue.forEach((d, i) => {
      if (claimed.has(i) || d.line.trim() !== text) return
      if (best === undefined || Math.abs(i - n.line) < Math.abs(best - n.line)) best = i
    })
    if (best === undefined) continue
    claimed.add(best)
    out.set(n.id, best)
  }
  for (const n of ordered) {
    if (out.has(n.id)) continue
    const ok = spoken(n.line) && !claimed.has(n.line)
    if (ok) claimed.add(n.line)
    out.set(n.id, ok ? n.line : undefined)
  }
  return out
}

/**
 * 删镜头：行从计划里去掉，已展开的节点和它们的产物必须留着。
 * 返回被删的那一行，调用方据此提示「N 个节点保留在画布上」并标记脱离计划；
 * 删除与标记同属一次事务，撤销一步即可整体恢复。
 */
export function dropShot(
  shots: Shot[],
  shotId: string,
): { shots: Shot[]; dropped: Shot | undefined } {
  const dropped = shots.find((s) => s.id === shotId)
  return { shots: dropped ? shots.filter((s) => s.id !== shotId) : shots, dropped }
}

/**
 * 新生成的分镜并入现有表格：按镜号对齐，手改过的行保留原样，
 * 其余行换成新内容但沿用原 id（已展开的镜头节点按 id 对应）。
 */
export function mergeShots(current: Shot[], drafts: Array<z.input<typeof ShotDraft>>): Shot[] {
  const byNo = new Map(current.map((s) => [s.no, s]))
  const out: Shot[] = drafts.map((d, i) => {
    const draft = ShotDraft.parse({ ...d, no: d.no ?? i + 1 })
    const old = byNo.get(draft.no)
    if (old?.edited) return old
    const id = old?.id ?? newShotId()
    return {
      ...draft,
      id,
      dialogue: reconcileDialogue(normalizeDialogue(id, old?.dialogue ?? []), draft.dialogue),
      ...(old?.assetBindings ? { assetBindings: old.assetBindings } : {}),
    }
  })
  // 手改过但新结果里没有的镜头也保留
  const seen = new Set(out.map((s) => s.no))
  for (const s of current) if (s.edited && !seen.has(s.no)) out.push(s)
  return out.sort((a, b) => a.no - b.no)
}

/** 组合只替换勾选的镜头字段。摄影机按零件合并，已有台词、正文和分段保持原样。 */
export function designShot(
  shot: Shot,
  design: CreativeDesign = {},
  duration?: number,
  parts: CameraParts = CAMERA_PARTS,
): Shot {
  const next = { ...shot }
  const images = { ...shot.directionImages }
  const seconds = duration ?? design.pacing?.pacing?.shotSeconds
  if (seconds !== undefined) next.duration = seconds
  const fields = {
    'camera.angle': 'cameraAngle',
    'camera.light': 'lighting',
    'camera.move': 'cameraMotion',
    palette: 'palette',
    emotion: 'emotion',
  } as const
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const value = design[key]
    if (!value) continue
    const field = fields[key]
    next[field] = value.template
    if (value.images?.length) images[field] = value.images
    else delete images[field]
  }
  if (parts.some((part) => design[part.key])) {
    const { picks, rest } = parseCamera(shot.camera ?? '', parts)
    const merged = parts.map((part) => {
      const p = design[part.key]
      if (!p) return part
      picks[part.key] = p.id
      if (p.images?.length) images[part.key] = p.images
      else delete images[part.key]
      return { ...part, options: [{ id: p.id, label: p.title, value: p.template }] }
    })
    next.camera = composeCamera(picks, rest, merged)
  }
  if (Object.keys(images).length) next.directionImages = images
  else delete next.directionImages
  const selected = designSubset(design, [...SCENE_KEYS, 'speech', 'bundle'])
  const creative = mergeDesign(shot.creative ?? {}, selected)
  if (creative) next.creative = creative
  else delete next.creative
  return next
}
