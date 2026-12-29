import { STYLE_PRESETS } from './looks'
import { PresetImages } from './presetImages'
import {
  definePromptPreset,
  type PromptPresetDefinition,
  SHOT_SLOTS,
  type ShotSlot,
} from '@plein/plugin-sdk'
import { z } from 'zod'

/**
 * 镜头与风格预设：运镜、景别、角度、光影、风格各一栏单选，拼成提示词末尾一两行可见、可改的文字。
 * 摄影描述写入提示词。用户添加的参考图按选用时的版本保存在节点中。
 */

const VIDEO = ['video.generate']
const PICTURE = ['image.generate', 'video.generate']

const slot = (
  s: ShotSlot,
  appliesTo: string[],
  list: Array<[id: string, title: string, template: string, description?: string]>,
) =>
  list.map(([id, title, template, description]) =>
    definePromptPreset({ id: `plein/${id}`, title, template, description, appliesTo, slot: s }),
  )

/** 不带速度的运镜：不动的，或描述里已经写明快慢的 */
export const NO_SPEED = new Set(
  ['static', 'handheld', 'push-fast', 'whip', 'dolly-zoom', 'rise', 'descend', 'rack'].map(
    (id) => `plein/cam-${id}`,
  ),
)

export const shotPresets: PromptPresetDefinition[] = [
  ...slot('camera.move', VIDEO, [
    ['cam-static', '固定机位', '固定机位，镜头不动，取景范围保持不变'],
    ['cam-push', '推近', '推近主体，细节渐渐占满画面'],
    ['cam-pull', '拉远', '拉远，逐步露出主体周围的环境'],
    ['cam-pan', '横摇', '水平横摇扫过画面，顺畅衔接左右空间'],
    ['cam-tilt', '升降', '垂直升降机位，镜头朝向不变'],
    ['cam-orbit', '环绕', '环绕主体，远近景物依次错开'],
    ['cam-follow', '跟拍', '跟拍主体同步移动，保持主体稳定在画内'],
    ['cam-handheld', '手持', '手持机位轻微晃动，保留自然呼吸感与临场感'],
    ['cam-truck', '横移', '沿主体侧面平行横移，前后景产生视差'],
    ['cam-push-fast', '急推', '镜头快速推向主体，突出关键细节'],
    ['cam-rise', '升起', '镜头从低处缓慢升起，逐步展开高处视野全貌'],
    ['cam-descend', '下降', '镜头从高处缓慢下降，视线稳步落向主体位置'],
    ['cam-low-follow', '贴地跟随', '贴地跟拍主体行进，凸显地面纵深与动势'],
    ['cam-aerial', '航拍', '从高空向前航拍，俯瞰地形的起伏'],
    ['cam-through', '穿越', '穿过前景的空隙，显露后方主体'],
    ['cam-pov', '主观视角', '沿主观视角前行，画面随第一人称视线移动'],
    ['cam-whip', '甩镜', '镜头高速横甩切换方向，画面带出明显动态模糊'],
    ['cam-dolly-zoom', '滑动变焦', '机位后移同时拉长焦距，主体大小不变，背景逐渐放大'],
    ['cam-rack', '移焦', '机位保持不动，焦点从前景平滑移至后方主体'],
  ]),
  ...slot('camera.shot', PICTURE, [
    ['shot-extreme-long', '大远景', '大远景，环境占据绝大部分画面，主体很小'],
    ['shot-long', '远景', '远景构图，完整呈现主体与周遭环境的比例关系'],
    ['shot-full', '全景', '全景，主体完整入画，四周留少量空间'],
    ['shot-medium', '中景', '中景，人物膝盖以上入画，兼顾动作与环境'],
    ['shot-close', '近景', '近景，人物胸部以上入画，突出神态'],
    ['shot-closeup', '特写', '特写镜头，紧密框住主体面部，凸显表情与眼神'],
    ['shot-detail', '大特写', '大特写镜头，聚焦主体局部细节、纹理与细微变化'],
  ]),
  ...slot('camera.angle', PICTURE, [
    ['angle-eye', '平视', '平视机位与主体视线齐平，呈现客观平实透视'],
    ['angle-low', '仰拍', '低角度仰拍，机位低于主体，增强高大与压迫感'],
    ['angle-high', '俯拍', '从主体上方斜向俯拍，交代地面与前后位置'],
    ['angle-bird', '鸟瞰', '正上方垂直鸟瞰，平面化呈现空间布局与几何关系'],
    ['angle-ots', '过肩', '过肩机位从前景肩侧望去，建立前后主体对话关系'],
    ['angle-pov', '主观视角', '第一人称主观视角，镜头代替观察者的双眼'],
  ]),
  ...slot('camera.light', PICTURE, [
    ['light-natural', '自然光', '柔和自然光均匀铺洒，明暗过渡平顺，色彩真实'],
    ['light-back', '逆光', '逆光勾勒主体轮廓，暗部保留细节'],
    ['light-side', '侧光', '单侧光斜射主体，塑造立体明暗对比与表面质感'],
    ['light-golden', '黄金时刻', '黄金时刻低角度暖金斜光，拉长投影并染暖边缘'],
    ['light-overcast', '阴天', '阴天均匀漫射天光，光质柔和，投影极浅且散开'],
    ['light-neon', '霓虹夜景', '冷暖霓虹光交错，在物体表面映出彩色反光'],
    ['light-candle', '烛光', '低照度暖黄烛光贴近照亮主体，暗部深沉且柔和'],
    ['light-hard', '硬光', '强烈顶部硬光直射，明暗分界利落，投影边缘锐利'],
    ['light-blue', '蓝调时刻', '日落后蓝调时刻冷色天光，光线柔和，色调沉静'],
    ['light-moon', '月光', '清冷银蓝月光斜洒，柔和照亮轮廓，暗部保留层次'],
    ['light-beam', '光束', '定向光束穿透微尘薄雾，在空间中形成清晰光路'],
    ['light-silhouette', '剪影', '强烈逆光勾勒暗色剪影，主体轮廓清晰且背景通亮'],
    ['light-rembrandt', '伦勃朗光', '侧上方主光斜照，暗侧脸颊留出清晰的三角光斑'],
    ['light-high', '高调', '高调均匀布光，画面明亮通透，阴影浅淡且干净'],
    ['light-low', '低调', '低调布光，大面积暗部衬出主体的局部亮面'],
    ['light-fluorescent', '荧光灯', '冷白荧光灯均匀照明，略偏青绿，阴影浅淡'],
    ['light-fire', '火光', '暖橙火光由侧下方映照，明暗起伏，边缘泛暖红'],
  ]),
  ...STYLE_PRESETS.map(({ id, title, template }) =>
    definePromptPreset({ id, title, template, slot: 'style', appliesTo: PICTURE }),
  ),
]

export const SPEEDS = { slow: '缓慢', normal: '', fast: '快速' } as const
export type ShotSpeed = keyof typeof SPEEDS

/** 节点上记的选择：选了哪些，以及上次插进提示词的原文（据此替换、判断有没有被手改） */
export const ShotPresetState = z.object({
  picks: z.partialRecord(z.enum(SHOT_SLOTS), z.string()).default({}),
  // 单项快照让已用的描述独立于预设目录。旧画布只有整行，仍可直接读取。
  applied: z
    .partialRecord(
      z.enum(SHOT_SLOTS),
      z.object({ title: z.string(), template: z.string(), images: PresetImages.optional() }),
    )
    .optional(),
  speed: z.enum(['slow', 'normal', 'fast']).optional(),
  lines: z.object({ camera: z.string().optional(), style: z.string().optional() }).default({}),
})
export type ShotPresetState = z.infer<typeof ShotPresetState>
export type ShotLines = ShotPresetState['lines']

/** 节点中的选择记录不进缓存键，实际送入的文字和图片才计入。 */
export const SHOT_PRESETS_KEY = 'shotPresets'

export function shotStateOf(v: unknown): ShotPresetState {
  const parsed = ShotPresetState.safeParse(v ?? {})
  if (!parsed.success) return { picks: {}, lines: {} }
  const state = parsed.data
  // 早期画布只保存整行，风格行只有一个选项，可以无损找回当时的描述。
  const style = state.picks.style
  if (style && !state.applied?.style && state.lines.style) {
    const template = /^风格：(.+)。$/u.exec(state.lines.style)?.[1]
    if (template) {
      const title = shotPresets.find((p) => p.id === style)?.title ?? '已选风格'
      state.applied = { ...state.applied, style: { title, template } }
    }
  }
  return state
}

/** 某种节点能用的栏：图片没有运镜 */
export function slotsFor(capability: string | undefined): ShotSlot[] {
  if (capability === 'video.generate')
    return ['camera.move', 'camera.shot', 'camera.angle', 'camera.light', 'style']
  if (capability === 'image.generate')
    return ['camera.shot', 'camera.angle', 'camera.light', 'style']
  return []
}

type Preset = Pick<PromptPresetDefinition, 'id' | 'template' | 'slot'> & {
  title?: string
  images?: string[]
}

/** 按选择拼出要插进提示词的行：镜头一行（运镜、景别、角度、光影），风格一行 */
export function composeShotLines(
  state: Pick<ShotPresetState, 'picks' | 'speed' | 'applied'>,
  presets: readonly Preset[],
  capability: string | undefined,
): ShotLines {
  const byId = new Map(presets.map((p) => [p.id, p]))
  const allowed = new Set(slotsFor(capability))
  const text = (s: ShotSlot) => {
    const id = allowed.has(s) ? state.picks[s] : undefined
    if (!id) return undefined
    const p = byId.get(id)
    const template = state.applied?.[s]?.template ?? (p?.slot === s ? p.template : undefined)
    return template?.trim().replace(/[，。]+$/u, '')
  }
  const move = text('camera.move')
  const speed =
    move && moveTakesSpeed(state.picks['camera.move']!, move) ? SPEEDS[state.speed ?? 'normal'] : ''
  const camera = [
    move && `${speed}${move}`,
    text('camera.shot'),
    text('camera.angle'),
    text('camera.light'),
  ]
    .filter(Boolean)
    .join('，')
  const style = text('style')
  const head = capability === 'video.generate' ? '镜头' : '画面'
  return {
    ...(camera ? { camera: `${head}：${camera}。` } : {}),
    ...(style ? { style: `风格：${style}。` } : {}),
  }
}

/** 上次插进去的行还在不在提示词里（没在就是被手改过） */
export function shotLinesIntact(prompt: string, lines: ShotLines) {
  return {
    camera: !lines.camera || prompt.includes(lines.camera),
    style: !lines.style || prompt.includes(lines.style),
  }
}

/**
 * 换上新的行：旧行还在就原地替换（新行为空时连同换行一起删掉），不在就把新行接到末尾。
 * 只动自己插进去的那几行，用户写的其他内容不碰
 */
export function applyShotLines(prompt: string, prev: ShotLines, next: ShotLines): string {
  let out = prompt
  for (const key of ['camera', 'style'] as const) {
    const old = prev[key]
    const now = next[key]
    if (old === now && (!now || out.includes(now))) continue
    if (old && out.includes(old)) {
      if (now) out = out.replace(old, () => now)
      else {
        const i = out.indexOf(old)
        const start = i > 0 && out[i - 1] === '\n' ? i - 1 : i
        const end =
          start === i && out[i + old.length] === '\n' ? i + old.length + 1 : i + old.length
        out = out.slice(0, start) + out.slice(end)
      }
    } else if (now) {
      out = out.trimEnd()
      out = out ? `${out}\n${now}` : now
    }
  }
  return out
}

const MOVE_WORDS = /推近|拉远|推镜|拉镜|摇镜|横摇|环绕|跟拍|跟随镜头|升降镜头|运镜|手持/
const STATIC_WORDS = /固定机位|镜头不动|静止镜头|机位保持不动|固定镜头/

/** 自写的运镜也可能已经给出速度，或描述的是固定机位。 */
export function moveTakesSpeed(id: string, template: string) {
  return (
    !NO_SPEED.has(id) &&
    !STATIC_WORDS.test(template) &&
    !/快速|缓慢|高速|慢速|匀速|急速/.test(template)
  )
}

/**
 * 明显的冲突，提示但不拦：
 * 固定机位却另写了运镜（或反过来）；图片节点里写了运镜；风格预设和 @风格卡一起用
 */
export function shotConflicts(input: {
  prompt: string
  state: ShotPresetState
  capability: string | undefined
  /** 提示词里 @ 了风格卡 */
  styleCard: boolean
}): string[] {
  const { prompt, state, capability } = input
  let rest: string = prompt
  for (const line of [state.lines.camera, state.lines.style])
    if (line) rest = rest.replace(line, '')
  const out: string[] = []
  const move = capability === 'video.generate' ? state.picks['camera.move'] : undefined
  const stationary =
    move === 'plein/cam-static' || STATIC_WORDS.test(state.applied?.['camera.move']?.template ?? '')
  if (move && stationary && MOVE_WORDS.test(rest))
    out.push('提示词里另写了运镜，和「固定机位」冲突')
  else if (move && !stationary && STATIC_WORDS.test(rest))
    out.push('提示词里写了固定机位，和所选运镜冲突')
  if (capability === 'image.generate' && (MOVE_WORDS.test(prompt) || prompt.includes('镜头：')))
    out.push('图片不会动，运镜描述最多被当成构图参考')
  if (state.picks.style && input.styleCard)
    out.push('同时用了风格预设和 @风格卡，两段描述可能打架；风格卡还会带上参考图')
  return out
}

/**
 * 改选择：算出新的提示词和要存的状态。picks 里给 null 表示清掉那一栏。
 * 旧行被手改过（不在提示词里了）时，新行接到末尾，手改的内容原样保留
 */
export function pickShotPresets(input: {
  prompt: string
  state: ShotPresetState
  change: { picks?: Partial<Record<ShotSlot, string | null>>; speed?: ShotSpeed }
  presets: readonly Preset[]
  capability: string | undefined
}): { prompt: string; state: ShotPresetState } {
  const { state, change } = input
  const picks = { ...state.picks }
  const applied = { ...state.applied }
  const touched = new Set<keyof ShotLines>()
  for (const slot of SHOT_SLOTS) {
    const id = change.picks?.[slot]
    if (id === undefined) continue
    touched.add(slot === 'style' ? 'style' : 'camera')
    delete applied[slot]
    if (!id) {
      delete picks[slot]
      continue
    }
    picks[slot] = id
    const item = input.presets.find((p) => p.id === id && p.slot === slot)
    if (item)
      applied[slot] = {
        title: item.title ?? id,
        template: item.template,
        ...(item.images?.length ? { images: [...item.images] } : {}),
      }
  }
  const speed = change.speed ?? state.speed
  if (change.speed && picks['camera.move']) touched.add('camera')
  const next = composeShotLines({ picks, speed, applied }, input.presets, input.capability)
  const lines = { ...state.lines }
  let prompt = input.prompt
  // 只替换涉及的行，改光影时既不更新旧画风，也不重新插入已被用户删掉的风格行。
  for (const key of touched) {
    prompt = applyShotLines(prompt, { [key]: lines[key] }, { [key]: next[key] })
    if (next[key]) lines[key] = next[key]
    else delete lines[key]
  }
  return { prompt, state: { picks, applied, ...(speed ? { speed } : {}), lines } }
}
