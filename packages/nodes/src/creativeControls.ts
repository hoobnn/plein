import { SHOT_SLOTS } from '@plein/plugin-sdk'
import { z } from 'zod'
import { PresetImages } from './presetImages'
import { ASPECTS, GENERATION_COUNTS } from './prompts'
import { TRANSITIONS } from './sequence'

/** 可单独选用的画面设定。保留分镜原有的光影、配色和摄影机字段。 */
export const SCENE_KEYS = [
  'composition',
  'material',
  'weather',
  'timeOfDay',
  'era',
  'wardrobe',
  'action',
  'negative',
] as const
export const VISUAL_KEYS = [
  ...SCENE_KEYS,
  'palette',
  'emotion',
  'body',
  'lens',
  'focal',
  'aperture',
] as const
export const BUNDLE_KEYS = [
  ...SHOT_SLOTS,
  ...VISUAL_KEYS,
  'speech',
  'transition',
  'pacing',
  'music',
] as const
export type BundleKey = (typeof BUNDLE_KEYS)[number]
export type DesignKey = BundleKey | 'bundle'

export const TransitionSettings = z.strictObject({
  transition: z.enum(TRANSITIONS),
  transitionDuration: z.number().min(0.2).max(2),
})
export const PaceSettings = z.strictObject({
  shotSeconds: z.number().int().min(1).max(30),
  speed: z.number().min(0.25).max(4),
  lineGap: z.number().min(0).max(10),
})
export const SpeechSettings = z.strictObject({
  speed: z.number().min(0.5).max(2),
  emotion: z
    .enum(['happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised', 'calm'])
    .optional(),
})
const stage = z.strictObject({
  model: z.string().trim().min(1).max(300).optional(),
  resolution: z.string().trim().min(1).max(48).optional(),
  count: z.number().int().min(1).max(GENERATION_COUNTS.image).optional(),
})
/** 组合只引用同一账号可选的项目，不能嵌套组合，也不会替换节点的主体提示词。 */
export const BundleSettings = z
  .strictObject({
    picks: z.partialRecord(z.enum(BUNDLE_KEYS), z.string().min(1).max(200)).default({}),
    aspectRatio: z.enum(ASPECTS).optional(),
    image: stage.optional(),
    video: stage
      .extend({
        count: z.number().int().min(1).max(GENERATION_COUNTS.video).optional(),
        audio: z.boolean().optional(),
        duration: z.number().int().min(1).max(30).optional(),
      })
      .optional(),
  })
  .refine(
    (p) =>
      p.aspectRatio ||
      [p.picks, p.image, p.video].some(
        (values) => values && Object.values(values).some((v) => v !== undefined),
      ),
    '请至少选择一项创作参数',
  )
export type BundleSettings = z.infer<typeof BundleSettings>

const line = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\r\n]+$/, '请写成一行')
export const extraSettings = {
  still: line.optional(),
  positive: line.optional(),
  transition: TransitionSettings.optional(),
  pacing: PaceSettings.optional(),
  speech: SpeechSettings.optional(),
}

/** 画布只依赖选用时的快照，不按 id 回查目录；组合本身只带名称和独立上传的图。 */
const choice = z.strictObject({
  id: z.string().min(1).max(200),
  title: z.string().max(40),
  template: z.string().max(8000),
  images: PresetImages.optional(),
  ...extraSettings,
})
export type PresetChoice = z.infer<typeof choice>
export const CreativeDesign = z.partialRecord(z.enum([...BUNDLE_KEYS, 'bundle']), choice)
export type CreativeDesign = z.infer<typeof CreativeDesign>
export const designOf = (value: unknown): CreativeDesign =>
  value ? (CreativeDesign.safeParse(value).data ?? {}) : {}

export function presetChoice(p: PresetChoice): PresetChoice {
  const { id, title, template, images, still, positive, transition, pacing, speech } = p
  return {
    id,
    title,
    template,
    ...(images?.length && { images: [...images] }),
    ...(still && { still }),
    ...(positive && { positive }),
    ...(transition && { transition }),
    ...(pacing && { pacing }),
    ...(speech && { speech }),
  }
}

export function designSubset(design: CreativeDesign, keys: readonly DesignKey[]): CreativeDesign {
  const result: CreativeDesign = {}
  for (const key of keys) if (design[key]) result[key] = design[key]
  return result
}

export function mergeDesign(design: CreativeDesign, patch: CreativeDesign) {
  const merged = { ...design, ...patch }
  for (const key of Object.keys(merged) as DesignKey[]) if (!merged[key]) delete merged[key]
  return Object.keys(merged).length ? merged : undefined
}

export const VISUAL_LABELS = {
  composition: '构图',
  material: '材质',
  weather: '天气',
  timeOfDay: '时间',
  era: '年代',
  wardrobe: '服装',
  action: '动作',
  negative: '负面提示词',
  palette: '配色',
  emotion: '情绪',
  body: '机身',
  lens: '镜头',
  focal: '焦距',
  aperture: '光圈',
} as const

/** 模型须显式声明可传的专属参数，不根据平台名称猜测其能力。 */
export function negativeField(model?: {
  optionsSchema?: unknown
  options?: z.ZodObject
  limits?: { negativePrompt?: boolean }
}) {
  if (model?.limits?.negativePrompt === false) return
  const props = (model?.optionsSchema as { properties?: Record<string, { type?: string }> })
    ?.properties
  // 浏览器目录是 JSON Schema，服务端的 ModelSpec 仍是生成该目录的 Zod 对象。
  return (['negative_prompt', 'negativePrompt'] as const).find((k) => {
    if (props) return props[k]?.type === 'string'
    const field = model?.options?.shape[k]
    return field && z.toJSONSchema(field, { io: 'input', unrepresentable: 'any' }).type === 'string'
  })
}

/** 正文、上游连线、主体引用均独立于预设。静帧取起势，视频取动作过程。 */
export function visualText(design: CreativeDesign, video: boolean, nativeNegative = false) {
  return VISUAL_KEYS.flatMap((key) => {
    const p = design[key]
    if (!p) return []
    if (key === 'negative') return nativeNegative || !p.positive ? [] : [p.positive]
    const text = key === 'action' && !video && p.still ? p.still : p.template
    return text ? [VISUAL_LABELS[key] + '：' + text] : []
  }).join('；')
}

/** 硬切没有交叠；剪辑节奏只改倍速和对白间隔，保留入点、出点、片段身份和所有音轨。 */
export function transitionParams(p: PresetChoice) {
  const value = p.transition
  if (!value) return {}
  return value.transition === '无' ? { transition: value.transition } : value
}

export function clipPace(p: PresetChoice) {
  return p.pacing ? { speed: p.pacing.speed, lineGap: p.pacing.lineGap } : {}
}
