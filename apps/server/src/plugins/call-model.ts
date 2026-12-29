import { type Capability, parseModelRef, ProviderError } from '@plein/plugin-sdk'
import type { PluginRegistry } from './registry'

/** 预检与提交共享的静态约束。只读已加载的本地目录，不访问平台或账户。 */
export function resolveCallModel(
  registry: PluginRegistry,
  capability: Capability,
  ref: string,
  usage?: 'agent',
) {
  const parsed = parseModelRef(ref)
  if (!parsed) throw new ProviderError('invalid_input', `模型引用格式不正确：${ref}`)
  const entry = registry.providers.get(parsed.provider)
  if (!entry)
    throw new ProviderError('unavailable', `平台 ${parsed.provider} 未安装，请重新选择模型`, {
      retryable: false,
    })
  const model = entry.def.models.find((m) => m.id === parsed.model)
  if (!model)
    throw new ProviderError(
      'invalid_input',
      `平台 ${entry.def.title} 没有模型 ${parsed.model}，请重新选择已接入的模型`,
    )
  if (model.agentOnly && usage !== 'agent')
    throw new ProviderError('invalid_input', '该模型仅供 Plein 内置 Agent 使用')
  if (!model.capabilities.includes(capability))
    throw new ProviderError('invalid_input', `模型 ${model.title} 不支持 ${capability}`)
  return { parsed, entry, model }
}
