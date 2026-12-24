/**
 * 全片画风预设。选中后写进画风描述，用户可以继续改写；
 * 描述与镜头内容分开存放，更换画风不需要重写每一镜。
 * tone 只用于选项前的色样（天空、远景、地面），提示大致色调，不进提示词。
 */
export const LOOKS = [
  {
    label: '真人实拍',
    group: '实拍',
    tone: ['#cfe0ec', '#7d9a8a', '#4c5a4e'],
    value: '真人实拍电影质感，自然光，真实皮肤和材质',
  },
  {
    label: '电影胶片',
    group: '实拍',
    tone: ['#e6c9a0', '#a3714d', '#4e3a30'],
    value: '35mm 电影胶片质感，细腻颗粒，暖色调，浅景深',
  },
  {
    label: '韩剧暖调',
    group: '实拍',
    tone: ['#fbe9d7', '#e3bfa6', '#b98d78'],
    value: '韩剧质感，柔焦，奶油暖调，干净的室内光',
  },
  {
    label: '日系清新',
    group: '实拍',
    tone: ['#e3f1f3', '#b7d3c4', '#8fb3a4'],
    value: '日系清新实拍，低饱和，柔和自然光，空气感',
  },
  {
    label: '港风',
    group: '实拍',
    tone: ['#1f3a5f', '#c2325a', '#f0a23c'],
    value: '九十年代港片风格，霓虹色调，高反差，轻微颗粒',
  },
  {
    label: '古装影视',
    group: '实拍',
    tone: ['#ead9b5', '#a5563f', '#4a3428'],
    value: '古装影视剧质感，考究服化道，柔和烛光与自然光，典雅配色',
  },
  {
    label: '悬疑冷调',
    group: '实拍',
    tone: ['#6f8f9c', '#2f4a56', '#121d24'],
    value: '悬疑片质感，冷青色调，低调布光，暗部深沉',
  },
  {
    label: '赛博朋克',
    group: '实拍',
    tone: ['#2a1458', '#e0339b', '#23c4e0'],
    value: '赛博朋克实拍，冷暖撞色霓虹，潮湿反光，高密度城市',
  },
  {
    label: '黑色电影',
    group: '实拍',
    tone: ['#d9d9d9', '#6b6b6b', '#141414'],
    value: '黑色电影，高反差黑白，硬光，百叶窗阴影',
  },
  {
    label: '史诗科幻',
    group: '实拍',
    tone: ['#d8a878', '#5f7f92', '#1f2f3d'],
    value: '史诗科幻电影质感，宏大尺度，体积光，低饱和冷暖对比',
  },
  {
    label: '3D 动画',
    group: '动画与绘画',
    tone: ['#8fd3ff', '#ffc45c', '#5fc27e'],
    value: '三维动画电影风格，圆润造型，柔和光照，色彩明亮',
  },
  {
    label: '日式动画',
    group: '动画与绘画',
    tone: ['#69b7f2', '#f7f3e8', '#57a56a'],
    value: '日式二维动画，干净线条，赛璐璐上色，细腻天空和光影',
  },
  {
    label: '国漫',
    group: '动画与绘画',
    tone: ['#f1d9c4', '#c8434a', '#2f6f7e'],
    value: '国风三维动画，精致五官，飘逸服饰，电影级光影',
  },
  {
    label: '手绘绘本',
    group: '动画与绘画',
    tone: ['#fdf0d5', '#f2a97e', '#9cc0a0'],
    value: '儿童绘本水彩手绘，柔软笔触，纸张纹理，温暖配色',
  },
  {
    label: '水墨国风',
    group: '动画与绘画',
    tone: ['#f3f1ea', '#a9aba6', '#3a3d3c'],
    value: '水墨国风，大面积留白，淡雅墨色，宣纸质感',
  },
  {
    label: '黏土定格',
    group: '动画与绘画',
    tone: ['#f5d9b8', '#e2836a', '#6f9f86'],
    value: '黏土定格动画，手工捏制质感，微缩场景，柔和棚拍光',
  },
  {
    label: '美式漫画',
    group: '动画与绘画',
    tone: ['#ffd93b', '#e8352e', '#1c3fa8'],
    value: '美式漫画，粗黑描线，网点阴影，高饱和撞色',
  },
  {
    label: '厚涂油画',
    group: '动画与绘画',
    tone: ['#d9a441', '#8a3f2a', '#2f4a3c'],
    value: '厚涂油画，可见笔触，浓郁色彩，古典光影',
  },
  {
    label: '剪纸',
    group: '动画与绘画',
    tone: ['#fbe3cf', '#e4572e', '#8f1d21'],
    value: '分层剪纸，纸张厚度与投影清晰，色块简洁',
  },
  {
    label: '像素',
    group: '动画与绘画',
    tone: ['#5c94fc', '#e8a33d', '#3aa655'],
    value: '复古像素画，低分辨率色块，有限色板',
  },
] as const

export const LOOK_GROUPS = ['实拍', '动画与绘画'] as const

export const lookLabel = (value: string) => LOOKS.find((item) => item.value === value.trim())?.label
