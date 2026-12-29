import { type Catalog, SHOT_SLOTS, type ShotSlot } from '@plein/plugin-sdk'
import { z } from 'zod'
import { CAMERA_PARTS, PALETTES } from './cinematography'
import { STYLE_PRESETS } from './looks'
import { EMOTIONS } from './moods'
import { ASPECTS, corePrompts, GENERATION_COUNTS } from './prompts'
import { shotPresets } from './shotPresets'
import { PresetImages } from './presetImages'
import {
  BUNDLE_KEYS,
  BundleSettings,
  type CreativeDesign,
  extraSettings,
  presetChoice,
  SCENE_KEYS,
} from './creativeControls'
import { PRODUCTION_PRESETS } from './productionPresets'

export const PRESET_KINDS = [
  ...SHOT_SLOTS,
  'palette',
  'emotion',
  'body',
  'lens',
  'focal',
  'aperture',
  'image',
  'video',
  'script',
  'music',
  ...SCENE_KEYS,
  'speech',
  'transition',
  'pacing',
  'bundle',
] as const
export type PresetKind = (typeof PRESET_KINDS)[number]

const targets = {
  image: 'image.generate',
  video: 'video.generate',
  script: 'plein/llm',
  music: 'audio.music',
} as const
function isRecipe(kind: PresetKind): kind is keyof typeof targets {
  return Object.hasOwn(targets, kind)
}
function isShot(kind: PresetKind): kind is ShotSlot {
  return SHOT_SLOTS.some((s) => s === kind)
}

export function recipeKind(node: { type: string; capability?: string }) {
  return (Object.keys(targets) as Array<keyof typeof targets>).find(
    (key) => targets[key] === node.capability || targets[key] === node.type,
  )
}

export const PresetContent = z
  .strictObject({
    kind: z.enum(PRESET_KINDS),
    title: z
      .string()
      .trim()
      .min(1, '请填写预设名称')
      .max(40, '预设名称不能超过 40 字')
      .regex(/^[^\r\n]+$/, '名称不能换行'),
    template: z.string().trim().max(8000, '提示词不能超过 8000 字'),
    ...extraSettings,
    bundle: BundleSettings.optional(),
    images: PresetImages.optional(),
    colors: z
      .array(z.string().regex(/^#[0-9a-f]{6}$/i))
      .min(3)
      .max(4)
      .optional(),
    description: z.string().trim().max(160).optional(),
    params: z
      .strictObject({
        aspectRatio: z.enum(ASPECTS).optional(),
        count: z.number().int().min(1).max(GENERATION_COUNTS.image).optional(),
      })
      .optional(),
  })
  .superRefine((p, ctx) => {
    const invalid = (message: string) => ctx.addIssue({ code: 'custom', message })
    const optionalNote = p.kind === 'bundle' || p.kind === 'transition'
    if (!p.template && !optionalNote) invalid('请填写提示词')
    for (const key of ['bundle', 'speech', 'transition', 'pacing'] as const)
      if ((p.kind === key) !== !!p[key]) invalid('请检查预设类别与参数')
    if (p.still && p.kind !== 'action') invalid('只有人物动作能设置静帧姿态')
    if (p.positive && p.kind !== 'negative') invalid('只有负面提示词能设置正向写法')
    if (p.colors && p.colors.length !== (p.kind === 'style' ? 3 : p.kind === 'palette' ? 4 : 0))
      invalid('色样与预设类别不匹配')
    if (p.params && p.kind !== 'image' && p.kind !== 'video')
      invalid('只有图片和视频配方可设置生成参数')
    if (p.kind === 'video' && p.params?.count && p.params.count > GENERATION_COUNTS.video)
      invalid('视频配方的数量不能超过 ' + GENERATION_COUNTS.video)
    if (!isRecipe(p.kind)) {
      if (p.template.length > 500 || /[\r\n]/.test(p.template)) invalid('请用一行描述，最多 500 字')
      if (!optionalNote && !p.template.replace(/[，。]+$/u, '').trim()) invalid('请填写具体描述')
      if (p.description) invalid('只有创作配方可添加用途说明')
    }
  })
export type PresetContent = z.infer<typeof PresetContent>

/** id 不随改名变化。revision 仅个人保存的记录有，用于防止多个窗口互相覆盖。 */
export interface CreativePreset extends PresetContent {
  id: string
  revision?: string
}

export const BUILTIN_PRESETS: readonly CreativePreset[] = [
  ...STYLE_PRESETS.map(({ group: _group, colors, ...p }) => ({
    ...p,
    colors: [...colors],
    kind: 'style' as const,
  })),
  ...shotPresets.flatMap(({ id, title, template, slot }) =>
    slot && slot !== 'style' ? [{ id, title, template, kind: slot }] : [],
  ),
  ...PALETTES.map(({ id, label, value, colors }) => ({
    id: 'plein/palette-' + id,
    kind: 'palette' as const,
    title: label,
    template: value,
    colors: [...colors],
  })),
  ...EMOTIONS.map((p) => ({ ...p, kind: 'emotion' as const })),
  ...CAMERA_PARTS.flatMap((part) =>
    part.options.map((p) => ({
      id: 'plein/' + part.key + '-' + p.id,
      kind: part.key,
      title: p.label,
      template: p.value,
    })),
  ),
  ...corePrompts.map(({ id, title, template, description, appliesTo, params }) => {
    const kind = recipeKind({ type: appliesTo?.[0] ?? '' })
    if (!kind) throw new Error('未指定创作配方类型 ' + id)
    return {
      id,
      title,
      template,
      description,
      kind,
      ...(params ? { params: PresetContent.shape.params.parse(params) } : {}),
    }
  }),
  ...PRODUCTION_PRESETS,
]

const defaults = new Map(BUILTIN_PRESETS.map((p) => [p.id, p]))
export const builtinPreset = (id: string) => defaults.get(id)

/** 先完整解析，再一次性写入作品；不让失效的引用造成只套用半套参数。 */
export function bundleDesign(p: CreativePreset, items: readonly CreativePreset[]): CreativeDesign {
  if (p.kind !== 'bundle' || !p.bundle) throw new Error('请选择创作参数组合')
  const design: CreativeDesign = { bundle: presetChoice(p) }
  for (const key of BUNDLE_KEYS) {
    const id = p.bundle.picks[key]
    if (!id) continue
    const item = items.find((value) => value.id === id && value.kind === key)
    if (!item) throw new Error('组合中的预设不可用，请重新选择')
    design[key] = presetChoice(item)
  }
  return design
}

/** 内置项留在原位，自建项排在前面。没有个人变更时复用只读的内置目录。 */
export function creativePresets(edits: readonly CreativePreset[] = []): readonly CreativePreset[] {
  if (!edits.length) return BUILTIN_PRESETS
  const byId = new Map(edits.map((p) => [p.id, p]))
  return [
    ...edits.filter((p) => !defaults.has(p.id)),
    ...BUILTIN_PRESETS.map((p) => byId.get(p.id) ?? p),
  ]
}

/** 私有资产只来自个人预设，插件的公开提示词契约不含账号图片。 */
export type AccountPrompt = Catalog['prompts'][number] & { images?: string[] }

/** 只把生成器能用的条目投影到提示词目录。插件的条目与个人预设分开。 */
export function personalizedPrompts(
  registered: Catalog['prompts'],
  edits: readonly CreativePreset[],
): AccountPrompt[] {
  const changes = new Map(edits.map((p) => [p.id, p]))
  const inherited = registered.map(({ images: _ignored, ...p }: AccountPrompt) => {
    const edit = p.plugin === 'plein/core' && changes.get(p.id)
    if (!edit) return p
    const { title, template, description, params, images } = edit
    return { ...p, title, template, description, params, images }
  })
  const personal: AccountPrompt[] = []
  for (const { id, kind, title, template, description, params, images } of edits) {
    if (defaults.has(id)) continue
    const entry = { id, title, template, description, params, images, plugin: 'personal' }
    if (isRecipe(kind)) personal.push({ ...entry, appliesTo: [targets[kind]] })
    else if (isShot(kind))
      personal.push({
        ...entry,
        slot: kind,
        appliesTo:
          kind === 'camera.move' ? ['video.generate'] : ['image.generate', 'video.generate'],
      })
  }
  return [...personal, ...inherited]
}
