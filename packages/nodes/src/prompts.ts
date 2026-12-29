import { definePromptPreset } from '@plein/plugin-sdk'
import { MUSIC_STYLES } from './moods'

/** 与生成节点共用可设置的数量上限。具体模型的限制在套用时检查。 */
export const GENERATION_COUNTS = { image: 15, video: 4 } as const

/** 画幅从宽到高排；auto 为「智能」，交给模型按提示词或素材决定。各模型只显示自己支持的那些 */
export const ASPECTS = ['auto', '21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16'] as const

/**
 * 内置提示词预设：短剧常用的出图 / 视频 / 剧本写法。
 * `【…】` 是待填的占位，选用后生成器选中第一个，直接打字替换。
 */
export const corePrompts = [
  definePromptPreset({
    id: 'plein/three-view',
    title: '角色三视图',
    description: '正面、侧面、背面全身设定图，做角色卡参考图',
    template:
      '角色三视图设定稿，横向三列等高排布，从左到右依次为【角色】的正面、正侧面、背面全身站姿。三视图中角色五官、头身比例、发型与服装配件保持一致并水平对齐，纯白干净背景，柔和均匀平光照明，轮廓边缘利落，布料折痕与配饰色彩分区清楚。',
    appliesTo: ['image.generate'],
    params: { aspectRatio: '16:9', count: 1 },
  }),
  definePromptPreset({
    id: 'plein/expression-sheet',
    title: '表情九宫格',
    description: '同一角色九种表情的胸像',
    template:
      '3×3 九宫格角色表情设定表，按从左到右、从上到下顺序，依次呈现【角色】的开心、愤怒、悲伤、惊讶、恐惧、厌恶、平静、害羞、坚定九种情绪。九格统一正面胸像构图与浅灰背景，柔和正面平光，同一角色五官、发型与衣领保持一致，眉眼嘴角随情绪准确变化。',
    appliesTo: ['image.generate'],
    params: { aspectRatio: '1:1', count: 1 },
  }),
  definePromptPreset({
    id: 'plein/multi-angle',
    title: '多机位九宫格',
    description: '同一时刻的九个机位，挑镜头用',
    template:
      '3×3 九宫格多机位分镜图，从左到右、从上到下依次用远景、全景、中景、近景、特写、俯拍、仰拍、过肩、主观视角定格同一时刻的【场景与动作】。九格共享同一空间，人物造型、服装、道具位置、主光方向与色调一致，仅机位与焦段随景别切换。',
    appliesTo: ['image.generate'],
    params: { aspectRatio: '16:9', count: 1 },
  }),
  definePromptPreset({
    id: 'plein/continuous-storyboard',
    title: '连贯分镜四宫格',
    description: '按时间顺序的四格分镜',
    template:
      '2×2 四宫格连贯分镜图，按从左到右、从上到下时间顺序演绎【剧情】，呈现起因、动作展开、关键转折到结果的连续推进。四格保持同一角色容貌、服装与场景布局，主光方向与环境色调统一，人物站位、朝向与道具状态前后衔接自然，每格有清晰的动作幅度变化。',
    appliesTo: ['image.generate'],
    params: { aspectRatio: '16:9', count: 1 },
  }),
  definePromptPreset({
    id: 'plein/plot-deduction',
    title: '剧情推演',
    description: '连入一张图，推演接下来的四个瞬间',
    template:
      '2×2 四宫格剧情推演分镜，按从左到右、从上到下时间顺序排列。左上首格承接参考图画面，其余三格沿【方向】顺次推演后续三个关键瞬间。四格延续参考图的人物相貌、服装、场景陈设、主光方向与色调，角色朝向、动作轨迹与道具状态逐格连贯推进。',
    appliesTo: ['image.generate'],
    params: { aspectRatio: '16:9', count: 1 },
  }),
  definePromptPreset({
    id: 'plein/slow-push',
    title: '缓推镜头',
    template:
      '单个连续镜头，沿镜头轴线缓慢匀速推近【主体】，从交代环境逐渐过渡到突出局部细节。焦点始终落在主体上，原有动作自然延续，前景与背景随距离变化产生轻微视差，结束时平稳停住。',
    appliesTo: ['video.generate'],
  }),
  definePromptPreset({
    id: 'plein/orbit',
    title: '环绕运镜',
    template:
      '单个连续镜头，以【主体】为中心，保持高度和距离，沿水平弧线匀速环绕半圈。主体始终居中，动作自然延续，远近景物依次错开，主光在场景中的方位保持不变，结束时平稳停住。',
    appliesTo: ['video.generate'],
  }),
  definePromptPreset({
    id: 'plein/script',
    title: '改写成短剧剧本',
    description: '把梗概写成分场剧本，再连到分镜节点',
    template:
      '将下方内容改写为竖屏短剧分场剧本。保留原有事实、人物关系和已有台词原文。每场标明时间、地点、出场人物，用可见的动作和反应推进情节，新增对白简短口语化。开头三秒切入冲突，结尾借未解的问题留下悬念。\n剧情：【剧情梗概】',
    appliesTo: ['plein/llm'],
  }),
  ...MUSIC_STYLES.map((p) => definePromptPreset({ ...p, appliesTo: ['audio.music'] })),
]

/** 某个节点可用的整段预设（行首 / 和预设菜单用；镜头 / 风格条的选项不算） */
export function presetsFor<P extends { appliesTo?: string[]; slot?: string }>(
  presets: readonly P[],
  node: { type: string; capability?: string },
): P[] {
  return presets.filter(
    (p) =>
      !p.slot &&
      (!p.appliesTo?.length ||
        p.appliesTo.includes(node.type) ||
        (!!node.capability && p.appliesTo.includes(node.capability))),
  )
}

/** 光标前正在输入的 / 查询：只在行首触发，返回 / 的位置和查询词 */
export function slashQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const lineStart = before.lastIndexOf('\n') + 1
  if (before[lineStart] !== '/') return null
  const query = before.slice(lineStart + 1)
  if (/\s/.test(query)) return null
  return { start: lineStart, query }
}

/** 第一个待填占位【…】的位置，用于插入后选中 */
export function firstPlaceholder(text: string, from = 0): { start: number; end: number } | null {
  const start = text.indexOf('【', from)
  if (start < 0) return null
  const end = text.indexOf('】', start)
  return end < 0 ? null : { start, end: end + 1 }
}
