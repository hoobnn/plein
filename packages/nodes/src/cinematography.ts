/**
 * 摄影机与配色预设。和运镜、角度、光影一样只是写进提示词的文字，不是平台的摄影控制参数；
 * 每一栏都可以空着，空着就由模型自己决定。
 */

export interface CinemaOption {
  id: string
  label: string
  /** 写进提示词的说法；几栏之间不能互相包含，否则无法从文字认回选择 */
  value: string
}

export const CAMERA_PARTS = [
  {
    key: 'body',
    label: '机身',
    options: [
      { id: 'digital', label: '数字电影机', value: '大画幅数字电影机，宽容度高' },
      { id: 'film35', label: '35mm 胶片', value: '35mm 胶片摄影机，细腻颗粒' },
      { id: 'film16', label: '16mm 胶片', value: '16mm 胶片摄影机，明显粗颗粒' },
      { id: 'mono', label: '黑白胶片', value: '黑白胶片，银盐颗粒' },
      { id: 'ccd', label: 'CCD 卡片机', value: '早期 CCD 卡片机，直闪，轻微噪点' },
      { id: 'phone', label: '手机实拍', value: '手机随手实拍，画面真实不修饰' },
    ],
  },
  {
    key: 'lens',
    label: '镜头',
    options: [
      { id: 'clean', label: '现代定焦', value: '现代定焦镜头，干净锐利' },
      { id: 'vintage', label: '复古镜头', value: '复古镜头，柔和眩光，边缘略软' },
      { id: 'anamorphic', label: '变形宽银幕', value: '变形宽银幕镜头，横向蓝色眩光，椭圆光斑' },
      { id: 'macro', label: '微距', value: '微距镜头，细节极近' },
      { id: 'fisheye', label: '鱼眼', value: '鱼眼镜头，边缘弯曲畸变' },
      { id: 'tilt', label: '移轴', value: '移轴镜头，微缩模型感' },
    ],
  },
  {
    key: 'focal',
    label: '焦距',
    options: [
      { id: '14', label: '14mm', value: '14mm 超广角，空间夸张' },
      { id: '24', label: '24mm', value: '24mm 广角，带出环境' },
      { id: '35', label: '35mm', value: '35mm 焦距，人与环境兼顾' },
      { id: '50', label: '50mm', value: '50mm 焦距，接近人眼' },
      { id: '85', label: '85mm', value: '85mm 中长焦，突出人物' },
      { id: '135', label: '135mm', value: '135mm 长焦，背景压缩' },
    ],
  },
  {
    key: 'aperture',
    label: '光圈',
    options: [
      { id: '1.4', label: 'f/1.4', value: 'f/1.4 浅景深，背景虚化' },
      { id: '2.8', label: 'f/2.8', value: 'f/2.8，背景轻微虚化' },
      { id: '5.6', label: 'f/5.6', value: 'f/5.6 中等景深' },
      { id: '11', label: 'f/11', value: 'f/11 深景深，前后都清晰' },
    ],
  },
] as const satisfies ReadonlyArray<{
  key: string
  label: string
  options: readonly CinemaOption[]
}>

export type CameraPart = (typeof CAMERA_PARTS)[number]['key']
export type CameraPicks = Partial<Record<CameraPart, string>>

/** 从文字里认回选了哪些；用户另写的部分放在 rest */
export function parseCamera(text: string): { picks: CameraPicks; rest: string } {
  const picks: CameraPicks = {}
  let rest = text
  for (const part of CAMERA_PARTS)
    for (const option of part.options)
      if (!picks[part.key] && rest.includes(option.value)) {
        picks[part.key] = option.id
        rest = rest.replace(option.value, '')
      }
  rest = rest
    .split(/[，；,;]/)
    .map((piece) => piece.trim())
    .filter(Boolean)
    .join('，')
  return { picks, rest }
}

/** 按机身、镜头、焦距、光圈的固定顺序拼成一句，自己写的接在后面 */
export function composeCamera(picks: CameraPicks, rest = ''): string {
  return [
    ...CAMERA_PARTS.map(
      (part) => part.options.find((option) => option.id === picks[part.key])?.value,
    ),
    rest.trim(),
  ]
    .filter(Boolean)
    .join('，')
}

/** 列表和按钮上用的短写：35mm 胶片 · 85mm · f/1.4 */
export function cameraLabel(text: string): string {
  const { picks, rest } = parseCamera(text)
  return [
    ...CAMERA_PARTS.map(
      (part) => part.options.find((option) => option.id === picks[part.key])?.label,
    ),
    rest,
  ]
    .filter(Boolean)
    .join(' · ')
}

export interface Palette {
  label: string
  value: string
  /** 只用于界面预览；提示词里写颜色的名字，不写色值 */
  colors: readonly string[]
}

export const PALETTES: readonly Palette[] = [
  {
    label: '青橙',
    value: '青橙对比色调，暗部偏青，肤色与灯光偏橙',
    colors: ['#0f3b46', '#1f6f78', '#e8a15a', '#f3cfa0'],
  },
  {
    label: '暖黄怀旧',
    value: '暖黄怀旧色调，琥珀色高光，褐色暗部',
    colors: ['#4a321f', '#9a6a35', '#d9a657', '#f2ddb0'],
  },
  {
    label: '冷青悬疑',
    value: '冷青色调，低饱和，暗部深沉',
    colors: ['#0d1b22', '#24434d', '#5f8288', '#b7c8c6'],
  },
  {
    label: '雾蓝米白',
    value: '雾蓝与米白色调，低反差，安静柔和',
    colors: ['#5d7384', '#9db2bf', '#d8d5c9', '#f3efe6'],
  },
  {
    label: '日系清新',
    value: '日系清新色调，浅绿与浅蓝，明亮低饱和',
    colors: ['#8fb7a4', '#b9d6d8', '#e9efe3', '#fbf8ee'],
  },
  {
    label: '港片霓虹',
    value: '港片霓虹色调，品红与青绿撞色，夜色浓郁',
    colors: ['#14112b', '#c02a6b', '#17a39a', '#f1b64c'],
  },
  {
    label: '墨绿暖灯',
    value: '墨绿与暖黄灯光色调，浓郁复古',
    colors: ['#12291f', '#2f5a43', '#b98a3a', '#ecd28f'],
  },
  {
    label: '糖果粉彩',
    value: '糖果粉彩色调，粉、薄荷与奶油黄，轻快',
    colors: ['#f0a7b8', '#a9dccb', '#f7e3a1', '#c9b6e4'],
  },
  {
    label: '沙漠史诗',
    value: '沙漠史诗色调，赭石与沙金，天空灰蓝',
    colors: ['#5b3a24', '#b8753e', '#e0b679', '#8fa3ad'],
  },
  {
    label: '蓝调暮色',
    value: '蓝调暮色，深蓝天光，零星暖灯',
    colors: ['#101d3c', '#2e4a7d', '#7f93b8', '#f0b36a'],
  },
  {
    label: '暗红压抑',
    value: '暗红色调，红黑对比，压抑紧张',
    colors: ['#16070a', '#5a1218', '#a32a2a', '#d9a08a'],
  },
  {
    label: '黑白',
    value: '黑白影调，灰阶层次丰富',
    colors: ['#111111', '#555555', '#a5a5a5', '#ededed'],
  },
]
