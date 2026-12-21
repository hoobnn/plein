import { z } from 'zod'
import { adapterToProvider, listChannelModels, providerPlugin } from '../bridge'
import { channelAdapter } from '../modelbay'

const adapter = channelAdapter('openai')
const listRemoteModels = listChannelModels(adapter)

export const openaiProvider = adapterToProvider(adapter, {
  description: 'OpenAI 官方 API：对话、内置 Agent、图片生成与蒙版编辑。',
  settings: z.object({}),
  secrets: [{ name: 'OPENAI_API_KEY', title: 'API Key', required: true }],
  poll: false,
  // 列表按账号权限返回，没返回不代表下线，不标可用性
  remoteModelsScope: [],
  listRemoteModels,
  async test(ctx) {
    await listRemoteModels(ctx)
  },
})

export const openaiPlugin = providerPlugin(openaiProvider, ['api.openai.com'], '0.1.3')
