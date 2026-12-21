import { ProviderError } from '@plein/plugin-sdk'
import { z } from 'zod'
import { adapterToProvider, providerPlugin } from '../bridge'
import { channelAdapter } from '../modelbay'

const KEY = 'DEEPSEEK_API_KEY'

export const deepseekProvider = adapterToProvider(channelAdapter('deepseek'), {
  description: 'DeepSeek 官方 API：对话与内置 Agent；连接测试仅检查本地配置，不调用计费模型',
  settings: z.object({}),
  secrets: [{ name: KEY, title: 'API Key', required: true }],
  // modelbay 没有提供免费的鉴权探针
  testScope: 'configuration',
  async test(ctx) {
    if (!ctx.secret(KEY)?.trim()) throw new ProviderError('auth', `请配置 ${KEY}`)
    ctx.log('本地密钥已填写，未验证网络、鉴权或余额')
  },
})

export const deepseekPlugin = providerPlugin(deepseekProvider, ['api.deepseek.com'])
