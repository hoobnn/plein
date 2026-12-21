import { isSelectable, type PlatformAdapter } from 'modelbay'
import {
  PLAN_CHANNEL,
  QWEN_PLAN_CHANNEL,
  PLAN_API_KEY,
  PLAN_BASE_URL,
  QWEN_PLAN_API_KEY,
  QWEN_PLAN_BASE_URL,
} from 'modelbay/bailian'
import { ProviderError } from '@plein/plugin-sdk'
import { z } from 'zod'
import { adapterModels, adapterToProvider, providerPlugin } from '../bridge'
import { channelAdapter } from '../modelbay'

// Token Plan 的所有模型都限定在交互式智能体内。小满仅通过支持工具调用的对话模型发起请求。
function tokenPlan(adapter: PlatformAdapter, key: string, baseUrl: string) {
  const { title } = adapter
  const chat = adapterModels(adapter, adapter.channels[0]!, isSelectable).filter(
    (spec) => spec.capabilities.includes('text.chat') && spec.features?.includes('tools'),
  )
  const provider = adapterToProvider(adapter, {
    description: '仅用于小满内置智能体对话。请填写对应套餐的专属密钥，团队版模型需相应权限。',
    settings: z.object({}),
    models: chat.map((spec) => ({
      ...spec,
      agentOnly: true,
      title: spec.teamOnly ? `${spec.title}（团队版）` : spec.title,
    })),
    secrets: [{ name: key, title: `${title} API Key`, required: true }],
    poll: false,
    testScope: 'configuration',
    async test(ctx) {
      if (!ctx.secret(key)?.trim()) throw new ProviderError('auth', `请配置 ${key}`)
      ctx.log('本地密钥已填写，未验证套餐权限或余额')
    },
    beforeSubmit(req) {
      if (req.usage !== 'agent' || req.capability !== 'text.chat')
        throw new ProviderError('invalid_input', 'Token Plan 仅供 Plein 内置智能体对话使用')
    },
  })
  return { provider, plugin: providerPlugin(provider, [new URL(baseUrl).hostname]) }
}

export const { plugin: bailianPlanPlugin, provider: bailianPlanProvider } = tokenPlan(
  channelAdapter(PLAN_CHANNEL),
  PLAN_API_KEY,
  PLAN_BASE_URL,
)
export const { plugin: qwenPlanPlugin, provider: qwenPlanProvider } = tokenPlan(
  channelAdapter(QWEN_PLAN_CHANNEL),
  QWEN_PLAN_API_KEY,
  QWEN_PLAN_BASE_URL,
)
