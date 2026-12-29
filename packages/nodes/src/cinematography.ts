/**
 * 摄影机与配色预设。和运镜、角度、光影一样通过提示词和可选参考图传给模型。
 * 每一栏都可以空着，空着就由模型自己决定。
 */

export interface CinemaOption {
  id: string
  label: string
  images?: string[]
  /** 写进提示词的说法，选项可以由多个分句组成 */
  value: string
}

export const CAMERA_PARTS = [
  {
    key: 'body',
    label: '机身',
    options: [
      { id: 'digital', label: '数字电影机', value: '大画幅数字电影机，高光过渡柔和，暗部层次分明' },
      { id: 'film35', label: '35mm 胶片', value: '35mm 胶片摄影机，细密均匀颗粒，高光柔和' },
      { id: 'film16', label: '16mm 胶片', value: '16mm 胶片摄影机，暗部粗颗粒明显，边缘柔和' },
      { id: 'mono', label: '黑白胶片', value: '黑白胶片，银盐颗粒细腻，黑白灰阶层次分明' },
      { id: 'ccd', label: 'CCD 卡片机', value: '早期 CCD 卡片机，直闪偏硬，暗部带轻微彩噪' },
      { id: 'phone', label: '手机实拍', value: '手机随手实拍，日常直出质感，边缘略带数码锐化' },
    ],
  },
  {
    key: 'lens',
    label: '镜头',
    options: [
      { id: 'clean', label: '现代定焦', value: '现代定焦镜头，轮廓干净锐利，色彩还原中性通透' },
      { id: 'vintage', label: '复古镜头', value: '复古镜头，逆光泛柔和眩光，边缘成像略软带暗角' },
      {
        id: 'anamorphic',
        label: '变形宽银幕',
        value: '变形宽银幕镜头，横向蓝色拉丝眩光，椭圆光斑',
      },
      { id: 'macro', label: '微距', value: '微距镜头，极近对焦，清晰呈现表面细微肌理' },
      { id: 'fisheye', label: '鱼眼', value: '鱼眼镜头，强烈桶形畸变，四周线条向内弯曲' },
      { id: 'tilt', label: '移轴', value: '移轴镜头，倾斜窄焦平面，上下虚化呈微缩模型感' },
    ],
  },
  {
    key: 'focal',
    label: '焦距',
    options: [
      { id: '14', label: '14mm', value: '14mm 超广角，透视拉伸明显，空间纵深夸大' },
      { id: '24', label: '24mm', value: '24mm 广角，视野开阔，完整带出主体周边环境' },
      { id: '35', label: '35mm', value: '35mm 焦距，视野自然，兼顾主体与周围环境' },
      { id: '50', label: '50mm', value: '50mm 焦距，视角接近人眼，空间比例平实自然' },
      { id: '85', label: '85mm', value: '85mm 中长焦，拉近背景，突出主体' },
      { id: '135', label: '135mm', value: '135mm 长焦，背景明显压缩，前后景距离拉近' },
    ],
  },
  {
    key: 'aperture',
    label: '光圈',
    options: [
      { id: '1.4', label: 'f/1.4', value: 'f/1.4 浅景深，焦平面窄，背景柔和虚化' },
      { id: '2.8', label: 'f/2.8', value: 'f/2.8 浅景深，主体清晰，背景仍可辨认' },
      { id: '5.6', label: 'f/5.6', value: 'f/5.6 中等景深，主体完整清晰，远景略微柔化' },
      { id: '11', label: 'f/11', value: 'f/11 深景深，前景到远景轮廓均清晰呈现' },
    ],
  },
] as const satisfies ReadonlyArray<{
  key: string
  label: string
  options: readonly CinemaOption[]
}>

export type CameraPart = (typeof CAMERA_PARTS)[number]['key']
export type CameraParts = ReadonlyArray<{
  key: CameraPart
  label: string
  options: readonly CinemaOption[]
}>
export type CameraPicks = Partial<Record<CameraPart, string>>

const cameraText = (text: string) =>
  text
    .split(/[，；,;]/)
    .map((piece) => piece.trim())
    .filter(Boolean)
    .join('，')

/** 在完整分句上比较，避免把「35mm」认成「135mm」或「35mm 胶片摄影机」的一部分。 */
export const cameraPhrase = (text: string) => '，' + cameraText(text) + '，'

/** 从文字里认回选了哪些；用户另写的部分放在 rest */
export function parseCamera(
  text: string,
  parts: CameraParts = CAMERA_PARTS,
): { picks: CameraPicks; rest: string } {
  const picks: CameraPicks = {}
  let rest = cameraPhrase(text)
  for (const part of parts) {
    const option = part.options.find((item) => rest.includes(cameraPhrase(item.value)))
    if (!option) continue
    picks[part.key] = option.id
    rest = rest.replace(cameraPhrase(option.value), '，')
  }
  return { picks, rest: rest.slice(1, -1) }
}

/** 按机身、镜头、焦距、光圈的固定顺序拼成一句，自己写的接在后面 */
export function composeCamera(
  picks: CameraPicks,
  rest = '',
  parts: CameraParts = CAMERA_PARTS,
): string {
  return [
    ...parts.map((part) => part.options.find((option) => option.id === picks[part.key])?.value),
    rest.trim(),
  ]
    .filter(Boolean)
    .join('，')
}

/** 列表和按钮上用的短写：35mm 胶片 · 85mm · f/1.4 */
export function cameraLabel(text: string, parts: CameraParts = CAMERA_PARTS): string {
  const { picks, rest } = parseCamera(text, parts)
  return [
    ...parts.map((part) => part.options.find((option) => option.id === picks[part.key])?.label),
    rest,
  ]
    .filter(Boolean)
    .join(' · ')
}

export interface Palette {
  id: string
  label: string
  value: string
  /** 只用于界面预览；提示词里写颜色的名字，不写色值 */
  colors: readonly string[]
}

export const PALETTES: readonly Palette[] = [
  {
    id: 'teal-orange',
    label: '青橙',
    value: '深青暗部配青绿中调，肤色与主灯暖橙突出，高光泛浅杏金，细节通透',
    colors: ['#0f3b46', '#1f6f78', '#e8a15a', '#f3cfa0'],
  },
  {
    id: 'amber',
    label: '暖黄怀旧',
    value: '深褐暗部衬托暖棕主体，亮部泛琥珀金与浅米黄点缀，暖调柔和怀旧',
    colors: ['#4a321f', '#9a6a35', '#d9a657', '#f2ddb0'],
  },
  {
    id: 'cyan',
    label: '冷青悬疑',
    value: '暗部墨青，主体以低饱和青灰过渡，高光只留少量雾白',
    colors: ['#0d1b22', '#24434d', '#5f8288', '#b7c8c6'],
  },
  {
    id: 'mist',
    label: '雾蓝米白',
    value: '灰蓝轻压暗部，雾蓝与暖米灰铺陈主体，亮部透出柔米白，安静低反差',
    colors: ['#5d7384', '#9db2bf', '#d8d5c9', '#f3efe6'],
  },
  {
    id: 'fresh',
    label: '日系清新',
    value: '暗部清浅偏青绿，淡蓝与浅灰绿铺开明亮主体，高光浮暖乳白，空气通透',
    colors: ['#8fb7a4', '#b9d6d8', '#e9efe3', '#fbf8ee'],
  },
  {
    id: 'neon',
    label: '港片霓虹',
    value: '深靛紫压实夜色暗部，品红与青绿在中调对撞，霓虹亮部点缀暖金黄',
    colors: ['#14112b', '#c02a6b', '#17a39a', '#f1b64c'],
  },
  {
    id: 'green',
    label: '墨绿暖灯',
    value: '暗部墨绿，中间调偏橄榄绿，暖金与浅黄灯光点亮主体',
    colors: ['#12291f', '#2f5a43', '#b98a3a', '#ecd28f'],
  },
  {
    id: 'pastel',
    label: '糖果粉彩',
    value: '淡紫阴影与柔粉中间调，薄荷绿平衡暖色，奶油黄点亮高光',
    colors: ['#f0a7b8', '#a9dccb', '#f7e3a1', '#c9b6e4'],
  },
  {
    id: 'desert',
    label: '沙漠史诗',
    value: '暗部深赭褐，中间调偏赭石，高光沙金，远景点缀冷灰蓝',
    colors: ['#5b3a24', '#b8753e', '#e0b679', '#8fa3ad'],
  },
  {
    id: 'dusk',
    label: '蓝调暮色',
    value: '午夜深蓝铺底暗部，钴蓝与灰蓝过渡天光中调，零星暖橙灯光点缀亮部',
    colors: ['#101d3c', '#2e4a7d', '#7f93b8', '#f0b36a'],
  },
  {
    id: 'red',
    label: '暗红压抑',
    value: '黑红暗部衬托深酒红中间调，少量猩红强调重点，高光带灰杏色',
    colors: ['#16070a', '#5a1218', '#a32a2a', '#d9a08a'],
  },
  {
    id: 'monochrome',
    label: '黑白',
    value: '炭黑暗部保留细节，深浅灰阶拉出主体立体层次，高光落于干净亮白',
    colors: ['#111111', '#555555', '#a5a5a5', '#ededed'],
  },
]
