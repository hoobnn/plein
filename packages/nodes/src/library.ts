/**
 * 资产库的分类约定（前后端共用，纯数据）：每类资产对应哪种卡片节点、有哪些图片槽位和筛选标签，
 * 以及内置的官方风格 / 特效。
 *
 * Plein 不训练、不挂 LoRA，官方条目只是可编辑的风格提示词，
 * 用到画布上是一张风格卡，再连参考图才有更强的约束。特效同理：只有运镜 / 特效描述，不保证模型照做。
 */

export type LibraryKindId = 'character' | 'scene' | 'prop' | 'style' | 'effect'

export interface LibrarySlot {
  id: string
  label: string
  /** 一个槽位放几张；多张的按顺序排 */
  multiple?: boolean
  hint?: string
}

export interface LibraryTag {
  id: string
  label: string
  options: string[]
}

export interface LibraryKindSpec {
  id: LibraryKindId
  title: string
  /** 用到画布上展开成哪种卡片 */
  nodeType: string
  description: string
  /** 描述栏的标题与占位 */
  descriptionLabel: string
  placeholder: string
  slots: LibrarySlot[]
  tags: LibraryTag[]
  /** 有没有音色（只有角色） */
  voice?: boolean
  /** 有没有参考视频与适配模型（特效） */
  video?: boolean
}

const ERA = ['现代', '古风', '民国', '仙侠', '科幻', '奇幻']

/** 角色基础形象的四种图片；全身图继续作为生成时的第一参考。 */
export const CHARACTER_IMAGE_SLOTS = [
  {
    id: 'full_body',
    label: '全身定妆图',
    hint: '白底或干净背景的正面全身照，固定体型与服装，作为第一参考',
  },
  { id: 'portrait', label: '肖像／半身图', hint: '清晰展示脸部、发型与上半身，固定人物身份' },
  { id: 'character_3view', label: '角色设定图', hint: '正面、侧面与背面，固定多角度造型细节' },
  { id: 'face_grid', label: '情绪九宫格', hint: '同一人物的多种表情，作为情绪与表演参考' },
] as const satisfies readonly LibrarySlot[]

const CHARACTER_SLOT_ALIASES = new Map([
  ['main', 'full_body'],
  ['half', 'portrait'],
  ['emotions', 'face_grid'],
  ['sheet', 'character_3view'],
])
const CHARACTER_SLOT_IDS = new Set<string>(CHARACTER_IMAGE_SLOTS.map((slot) => slot.id))

export const LIBRARY_KINDS: readonly LibraryKindSpec[] = [
  {
    id: 'character',
    title: '角色',
    nodeType: 'plein/character',
    description:
      '角色造型：全身定妆图、肖像／半身图、情绪九宫格、角色设定图与音色，跨画布保持同一个人',
    descriptionLabel: '设定',
    placeholder: '外貌、发型、服装、性格，如：二十岁，黑长直，浅蓝卫衣配白色阔腿裤，爱笑',
    slots: [...CHARACTER_IMAGE_SLOTS, { id: 'extra', label: '其他参考', multiple: true }],
    tags: [
      { id: 'gender', label: '性别', options: ['女', '男', '其他'] },
      { id: 'age', label: '年龄段', options: ['儿童', '少年', '青年', '中年', '老年'] },
      {
        id: 'region',
        label: '文化区域',
        options: ['东亚', '欧美', '南亚', '中东', '非洲', '奇幻'],
      },
      { id: 'era', label: '年代', options: ERA },
    ],
    voice: true,
  },
  {
    id: 'scene',
    title: '场景',
    nodeType: 'plein/scene',
    description: '场景设定：主场景图、多角度与全景，固化地点、光线和氛围',
    descriptionLabel: '设定',
    placeholder: '时间、地点、光线、氛围、陈设，如：雨夜，老城区天台，霓虹反光，晾衣绳',
    slots: [
      { id: 'main', label: '主场景图' },
      { id: 'angle', label: '多角度', multiple: true, hint: '同一场景的不同机位' },
      { id: 'panorama', label: '全景' },
      { id: 'extra', label: '其他参考', multiple: true },
    ],
    tags: [
      { id: 'space', label: '空间', options: ['室内', '室外'] },
      { id: 'time', label: '时段', options: ['白天', '黄昏', '夜晚', '清晨'] },
      { id: 'era', label: '年代', options: ERA },
    ],
  },
  {
    id: 'prop',
    title: '道具',
    nodeType: 'plein/prop',
    description: '道具设定：跨镜头复用的关键物件，外观一次定死',
    descriptionLabel: '设定',
    placeholder: '材质、颜色、做旧程度，如：磨砂黑的旧打火机，铜盖有划痕',
    slots: [
      { id: 'main', label: '主图' },
      { id: 'angle', label: '多角度', multiple: true },
    ],
    tags: [{ id: 'era', label: '年代', options: ERA }],
  },
  {
    id: 'style',
    title: '风格',
    nodeType: 'plein/style',
    description: '风格库：画面风格提示词 + 参考图，整部片统一画风',
    descriptionLabel: '风格提示词',
    placeholder: '影调、质感、年代、镜头，如：90 年代港片，胶片颗粒，冷调霓虹，浅景深',
    slots: [{ id: 'ref', label: '参考图', multiple: true }],
    tags: [
      {
        id: 'category',
        label: '类别',
        options: ['摄影写实', '电影质感', '动漫', '插画', '国风', '3D', '复古'],
      },
    ],
  },
  {
    id: 'effect',
    title: '特效',
    nodeType: 'plein/effect',
    description: '特效库：运镜、转场与视觉特效的描述和参考视频，在视频提示词里 @ 引用',
    descriptionLabel: '运镜 / 特效描述',
    placeholder: '镜头怎么动、画面怎么变，如：镜头从高空俯冲穿过云层，贴近地面后急停',
    slots: [{ id: 'cover', label: '封面' }],
    tags: [{ id: 'category', label: '类别', options: ['运镜', '转场', '特效', '氛围'] }],
    video: true,
  },
]

export const libraryKind = (id: string) => LIBRARY_KINDS.find((k) => k.id === id)

/** 卡片节点类型 → 资产类别（画布上的卡片存入资产库时用） */
export const libraryKindOfNode = (nodeType: string | undefined) =>
  LIBRARY_KINDS.find((k) => k.nodeType === nodeType)

/** 内置的官方条目：只有提示词，没有图片，用到画布上可以再连参考图 */
export interface OfficialLibraryItem {
  id: string
  kind: 'style' | 'effect'
  name: string
  description: string
  tags: Record<string, string>
  models?: string[]
}

const style = (id: string, name: string, category: string, description: string) =>
  ({ id: `official/style/${id}`, kind: 'style', name, tags: { category }, description }) as const

const effect = (id: string, name: string, category: string, description: string) =>
  ({ id: `official/effect/${id}`, kind: 'effect', name, tags: { category }, description }) as const

export const OFFICIAL_LIBRARY: readonly OfficialLibraryItem[] = [
  style(
    'hk-film',
    '90 年代港片',
    '电影质感',
    '九十年代香港电影的彩色胶片颗粒，青蓝霓虹与暖黄街灯形成反差，浅景深配柔和光晕，暗部保留湿润反光',
  ),
  style(
    'cinematic',
    '电影写实',
    '电影质感',
    '35毫米胶片写实质感，自然主光配柔和轮廓光，低饱和克制色调，亮暗过渡平缓，清晰保留皮肤与材质纹理',
  ),
  style(
    'photo-portrait',
    '写实人像',
    '摄影写实',
    '85毫米定焦人像质感，侧前柔光箱均匀打光，背景干净虚化，肤色还原自然，清晰呈现皮肤纹理与发丝细节',
  ),
  style(
    'japanese-fresh',
    '日系清新',
    '摄影写实',
    '高调清透胶片质感，低对比柔光配合轻盈逆光，整体偏淡青绿与米白色调，暗部柔和抬亮，空气感通透干净',
  ),
  style(
    'anime-2d',
    '现代都市 2D 动漫',
    '动漫',
    '现代都市二维动画质感，细匀清晰的深色线稿配平涂赛璐璐色块，明快清爽的日景配色，背景层次写实，硬边光影分明',
  ),
  style(
    'ghibli',
    '吉卜力手绘',
    '动漫',
    '手绘赛璐璐动画质感，柔韧深棕细线稿配透明水彩晕染背景，柔和自然光漫射，温暖明净的草绿与天蓝色调，笔触温润',
  ),
  style(
    'guoman-cg',
    '国漫 CG',
    '动漫',
    '三维写实动画渲染质感，体积光穿过轻雾勾勒轮廓，细腻刻画织物光泽与分明发丝，光影对比立体饱满',
  ),
  style(
    'ink-wash',
    '水墨古风',
    '国风',
    '传统宣纸水墨画质感，墨色随纸纹自然浓淡晕染，保留飞白与大面积留白，以少量朱砂红点缀视觉重心，线条流畅写意',
  ),
  style(
    'xianxia',
    '东方玄幻',
    '国风',
    '东方奇幻绘画质感，青碧与鎏金为主色调，层次分明的云雾绕过远景，流动光带与细碎光尘柔和提亮主体边缘，光影通透',
  ),
  style(
    'pixar-3d',
    '3D 卡通',
    '3D',
    '三维卡通渲染质感，造型边缘圆润柔和，皮肤呈现通透的次表面散射光泽，全局柔光照亮立体材质，配色明快饱和',
  ),
  style(
    'clay',
    '黏土定格',
    '3D',
    '手工黏土定格动画质感，哑光塑形表面可见细微指纹与捏塑痕迹，微缩景深虚化前景背景，暖色柔光突出立体起伏',
  ),
  style(
    'cyberpunk',
    '赛博朋克',
    '电影质感',
    '赛博霓虹夜景质感，品红与青蓝霓虹灯牌映照在湿滑表面与轻薄烟雾中，高对比冷暖光效，体积光柱划开暗调层次',
  ),
  style(
    'retro-vhs',
    '复古录像带',
    '复古',
    '80年代模拟录像带质感，画面布满细密水平扫描线与粗噪点，色彩轻微溢出偏暖黄，边缘略带弯曲失真与微小抖动',
  ),
  style(
    'watercolor',
    '水彩插画',
    '插画',
    '透明水彩插画质感，可见粗糙水彩纸肌理，颜料沿水渍边缘自然晕开叠加，局部留白透出纸底，色调清新柔和',
  ),
  style(
    'gothic',
    '暗黑哥特',
    '插画',
    '暗黑哥特插画质感，强烈明暗反差下以深黑与暗红为主调，繁复尖拱与雕花纹样细密勾勒，冷硬侧光营造阴郁幽深氛围',
  ),
  effect(
    'drone-dive',
    '高空俯冲',
    '运镜',
    '镜头从高空云层上方垂直高速俯冲，穿破云雾贴近地面掠行，逼近主体前迅速减速稳住，随即转为平缓环绕',
  ),
  effect(
    'through-cloud',
    '穿云而入',
    '运镜',
    '镜头自云海之上平稳下推，径直穿过厚重翻涌的云层，云雾向画面四周散开后，下方开阔场景全貌逐渐清晰展开',
  ),
  effect(
    'bee-fpv',
    '穿梭运镜',
    '运镜',
    '第一视角穿越机高速贴地飞行，随地面起伏灵活侧倾转向，连续穿过门框与狭窄缝隙，前景物体飞速向两侧掠过',
  ),
  effect(
    'eye-push',
    '瞳孔推镜',
    '运镜',
    '镜头从面部特写平稳持续前推，直入漆黑瞳孔深处，穿过瞳孔映出的光影后无缝过渡，展开另一处全新空间场景',
  ),
  effect(
    'earth-zoom',
    '地球缩放',
    '运镜',
    '镜头从地面主体极速垂直拉远，依次掠过街区、云层与大陆轮廓，最终从太空俯瞰整颗星球',
  ),
  effect(
    'orbit',
    '环绕运镜',
    '运镜',
    '镜头保持高度与距离，沿水平弧线匀速绕主体半圈，主体始终居中，远近背景随视角变化产生明显视差',
  ),
  effect(
    'dolly-zoom',
    '希区柯克变焦',
    '运镜',
    '机位平稳后撤，同时拉长镜头焦距，主体在画面中的大小保持不变，背景迅速放大，空间仿佛向前挤压',
  ),
  effect(
    'bullet-time',
    '子弹时间',
    '特效',
    '主体动作瞬间凝固，飞溅的水滴与碎屑悬停半空，镜头沿弧线快速绕行，展现定格瞬间的空间层次',
  ),
  effect(
    'slow-explosion',
    '升格爆炸',
    '特效',
    '高速升格慢动作记录爆炸瞬间，炽热火球从中心缓慢膨胀翻涌，碎屑与火星向四周缓缓飞散，气浪冲击波逐层推开浓烟',
  ),
  effect(
    'product-sweep',
    '产品扫光',
    '特效',
    '深黑极简背景中，一道细长高光从一侧缓慢扫过主体表面，依次点亮边缘轮廓与材质光泽，同时镜头微微前推聚焦细节',
  ),
  effect(
    'underwater-slow',
    '水下慢镜头',
    '特效',
    '以升格慢动作呈现物体入水，水流包裹主体，水花与气泡向上翻涌，光线穿过水面投下游动的波纹',
  ),
  effect(
    'mirror-clone',
    '镜面分身',
    '特效',
    '镜头缓慢侧移穿过层层镜面，主体在镜中依次分裂出多个重影分身，各分身动作带细微时间延迟，空间反射逐层向深处延展',
  ),
  effect(
    'burning-open',
    '燃烧开场',
    '转场',
    '画面边缘燃起炽热火线并向内卷曲焦黑，火焰迅速向中心吞噬烧穿当前画面，火星与灰烬随热流飘散，显露出后方新场景',
  ),
  effect(
    'whip-pan',
    '甩镜转场',
    '转场',
    '镜头沿水平方向猛然高速横甩，画面瞬间拉出强烈横向动态模糊，借模糊惯性无缝切入下一场景后迅速制动稳住构图',
  ),
  effect(
    'match-cut',
    '匹配转场',
    '转场',
    '将前一场景中的关键轮廓保持在画面同一位置，沿着相同的动作方向，切到下一场景中形状相近的物体',
  ),
  effect(
    'neon-rain',
    '霓虹雨夜',
    '氛围',
    '暗夜中细雨斜密飘落，雨丝穿过霓虹灯束被照出清晰亮线，湿润地面映出随涟漪轻微晃动的拉长彩色倒影，水汽朦胧',
  ),
  effect(
    'golden-hour',
    '黄金时刻',
    '氛围',
    '日落前低角度暖金逆光斜照入画，细微尘埃在斜射光束中缓缓浮游，地面拖出修长暗影，主体边缘被均匀勾勒出明亮金边',
  ),
]

/**
 * 旧角色槽位兼容到四种基础图片。单张槽位多出来的图片放入其他参考，未知槽位原样保留。
 * 不按 assetId 去重：同一张图可以承担不同用途，历史图片也不能在迁移时被吞掉。
 */
export function normalizeLibraryImages<T extends { slot: string }>(
  kind: LibraryKindSpec | string,
  images: readonly T[],
): T[] {
  if ((typeof kind === 'string' ? kind : kind.id) !== 'character') return [...images]
  const used = new Set<string>()
  return images.map((image) => {
    let slot = CHARACTER_SLOT_ALIASES.get(image.slot) ?? image.slot
    if (CHARACTER_SLOT_IDS.has(slot)) {
      if (used.has(slot)) slot = 'extra'
      else used.add(slot)
    }
    return slot === image.slot ? image : { ...image, slot }
  })
}

/**
 * 从画布存回已关联的条目时，保留当前仍被引用图片的全部原槽位。
 * 同一素材可同时用于肖像和全身图，不能用 assetId → 单个槽位的 Map 覆盖其中一种用途。
 */
export function preserveLibraryImageSlots<T extends { slot: string; assetId: string }>(
  kind: LibraryKindSpec | string,
  current: readonly T[],
  previous: readonly T[],
): T[] {
  const slots = new Map<string, T[]>()
  for (const image of previous) {
    const list = slots.get(image.assetId) ?? []
    list.push(image)
    slots.set(image.assetId, list)
  }
  const seen = new Set<string>()
  const images = current.flatMap((image) => {
    if (seen.has(image.assetId)) return []
    seen.add(image.assetId)
    return slots.get(image.assetId) ?? [image]
  })
  return normalizeLibraryImages(kind, images)
}

/** 卡片上用的参考图顺序：兼容旧角色槽位，按槽位定义的顺序排，未知槽位放最后 */
export function orderedImages<T extends { slot: string }>(
  kind: LibraryKindSpec,
  images: readonly T[],
) {
  const rank = new Map(kind.slots.map((s, i) => [s.id, i]))
  return normalizeLibraryImages(kind, images).sort(
    (a, b) => (rank.get(a.slot) ?? kind.slots.length) - (rank.get(b.slot) ?? kind.slots.length),
  )
}

/** 用到画布上的图片素材：保持槽位顺序，同一张图承担多种用途时只连入一次。 */
export function libraryReferenceImageIds(
  kind: LibraryKindSpec,
  images: readonly { slot: string; assetId: string }[],
): string[] {
  return [...new Set(orderedImages(kind, images).map((image) => image.assetId))]
}

/**
 * 画布卡片连入的参考图分到槽位：第一张放第一个槽位，其余放最后一个可多张的槽位
 * （角色：全身定妆图 + 其他参考）。用户可以在资产库里再调。
 */
export function slotImages(kind: LibraryKindSpec, assetIds: readonly string[]) {
  const first = kind.slots[0]!
  const rest = [...kind.slots].reverse().find((s) => s.multiple) ?? first
  const seen = new Set<string>()
  const out: Array<{ slot: string; assetId: string }> = []
  for (const id of assetIds) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ slot: out.length === 0 ? first.id : rest.id, assetId: id })
  }
  // 只有一个单张槽位（如特效封面）时多出来的图丢掉，不塞进同一个单张槽位
  return rest.multiple ? out : out.slice(0, 1)
}
