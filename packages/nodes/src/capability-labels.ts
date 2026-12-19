const CAPABILITY_LABELS: Record<string, string> = {
  'text.chat': '文本',
  'image.generate': '图像',
  'image.process': '图片精修',
  'image.edit': '局部重绘',
  'video.generate': '视频',
  'audio.speech': '配音',
  'audio.music': '配乐',
  'audio.sfx': '音效',
  'audio.transcribe': '语音识别',
}

/** 设置中展示的模型能力名称 */
export const capabilityLabel = (capability: string) => CAPABILITY_LABELS[capability] ?? capability
