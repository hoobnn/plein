import { designOf, negativeField, visualText } from '@plein/nodes'
import { type ModelSpec, parseModelRef } from '@plein/plugin-sdk'
import type { InputIssue } from '@plein/protocol'

/** 在主体引用解析后执行。预设里的 @ 不会额外引用作品，手填的模型参数也不写回画布。 */
export function applyCreativeInputs(
  params: Record<string, unknown>,
  design: unknown,
  capability: string | undefined,
  spec: ModelSpec | undefined,
  notices: InputIssue[],
) {
  if (!design) return
  const choices = designOf(design)
  const notice = (message: string) => notices.push({ code: 'preset_adjusted', message })
  const model = String(params.model ?? '')
  if (capability === 'audio.speech') {
    const voice = choices.speech
    if (!voice?.speech) return
    const limits = spec?.limits
    // 只适配仍由预设写入的参数，手改的值照常进入模型校验。
    if (params.instruction === voice.template && limits?.instruction === false) {
      const tag = parseModelRef(model)?.provider === 'minimax/api' && voice.speech.emotion
      params.instruction = tag || ''
      notice(
        tag
          ? '模型仅支持情绪标签，配音风格已转为 ' + tag + '，手填的情绪优先'
          : '模型不支持自由语气，未发送配音风格中的语气指令',
      )
    }
    const speed = voice.speech.speed
    if (params.speed === speed && limits?.speed !== undefined) {
      const next =
        limits.speed === false ? 1 : Math.max(limits.speed.min, Math.min(limits.speed.max, speed))
      if (speed !== next) {
        params.speed = next
        notice('按模型支持范围，预设语速调整为 ' + next + ' 倍')
      }
    }
    return
  }
  if (capability !== 'image.generate' && capability !== 'video.generate') return
  const negative = choices.negative
  const field = negative && negativeField(spec)
  if (negative && field) {
    const options = (params.options ?? {}) as Record<string, Record<string, unknown>>
    const current = options[model] ?? {}
    const manual = current[field]
    if (manual == null || typeof manual === 'string') {
      const values = new Set([manual?.trim(), negative.template].filter(Boolean))
      params.options = { ...options, [model]: { ...current, [field]: [...values].join('，') } }
    }
  } else if (negative) {
    notice(
      negative.positive
        ? '模型未提供独立负面提示词，已采用「' + negative.title + '」的正向写法'
        : '模型未提供独立负面提示词，「' + negative.title + '」未生效。可在预设中补充正向写法',
    )
  }
  const text = visualText(choices, capability === 'video.generate', !!field)
  if (text) params.prompt = [String(params.prompt ?? '').trimEnd(), text].filter(Boolean).join('\n')
}
