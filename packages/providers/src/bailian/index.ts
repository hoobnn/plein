import {
  type CapabilityInput,
  type ModelSpec,
  type ProviderContext,
  ProviderError,
  type ProviderRequest,
} from '@plein/plugin-sdk'
import { z } from 'zod'
import {
  adapterModels,
  adapterToProvider,
  listChannelModels,
  optionsFromSchema,
  providerPlugin,
} from '../bridge'
import { channelAdapter, registryFor } from '../modelbay'

const adapter = channelAdapter('bailian')

const settings = z.object({
  region: z
    .enum(['cn-beijing', 'ap-southeast-1', 'us-east-1'])
    .default('cn-beijing')
    .meta({ title: '地域（须与 API Key 一致）' }),
  workspaceId: z
    .string()
    .regex(/^[a-zA-Z0-9-]*$/)
    .default('')
    .meta({ title: '业务空间 ID（留空使用 DashScope 兼容端点）' }),
  voice: z.string().default('Cherry').meta({ title: '默认音色' }),
  language: z.string().default('Auto').meta({ title: '语音语言' }),
  pollIntervalMs: z
    .number()
    .int()
    .min(1000)
    .max(60000)
    .default(10000)
    .meta({ title: '任务轮询间隔（毫秒）' }),
})

// 声明了 native 的百炼模型（文件转写、对口型、视频编辑等）只能走专用操作，节点只会提交通用能力
const channel = (model: ModelSpec) => registryFor(adapter).resolve(`bailian:${model.id}`)
const models = adapterModels(adapter, 'bailian', (declaration) => !declaration.native?.length).map(
  (model): ModelSpec => {
    const resolved = channel(model)
    const protocol = resolved?.channel.protocol
    if (protocol === 'understanding') return { ...model, transcriptionLanguage: false }
    // 适配器提交长图时强制选择类型，声明中的可选字段也要在表单和预检中体现此约束。
    const schema = resolved?.declaration.optionsSchema
    if (protocol === 'kling-long-image' && schema)
      return {
        ...model,
        options: optionsFromSchema({
          ...schema,
          required: [
            ...new Set([...(Array.isArray(schema.required) ? schema.required : []), 'skill']),
          ],
        }),
      }
    return model
  },
)

function defaultSpeechVoice(model: ModelSpec, { voice }: z.output<typeof settings>) {
  return model.voices?.some((item) => item.id === voice)
    ? voice
    : (model.limits?.speech?.defaultVoice ?? null)
}

/**
 * 节点总是带着模型提交，这时 modelbay 不会补默认音色，留空会被拒绝。
 * 音色分模型：设置里的默认音色只在模型列出它时使用，否则用模型声明的默认音色。
 */
function withDefaultVoice(
  request: ProviderRequest,
  ctx: ProviderContext<z.output<typeof settings>>,
): ProviderRequest {
  if (request.capability !== 'audio.speech') return request
  const input = request.input as CapabilityInput<'audio.speech'>
  if (input.voice) return request
  const model = models.find((item) => item.id === request.model)
  const voice = model && defaultSpeechVoice(model, ctx.settings)
  return voice ? ({ ...request, input: { ...input, voice } } as ProviderRequest) : request
}

export const bailianProvider = adapterToProvider(adapter, {
  id: 'aliyun/bailian',
  title: '阿里云百炼',
  description:
    '千问对话、图像、万相视频、语音合成与识别，以及可灵、Vidu、PixVerse 等第三方图片和视频模型（须先在百炼控制台开通）；连接测试仅检查本地配置，不调用计费模型',
  testScope: 'configuration',
  docsUrl: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key',
  channel: 'bailian',
  models,
  defaultSpeechVoice,
  pollable(model, selected) {
    // 原生文生图同步返回，第三方绘图、图像处理、视频和音乐走异步任务。
    return (selected ? [selected] : model.capabilities).some(
      (capability) =>
        capability === 'video.generate' ||
        capability === 'image.edit' ||
        capability === 'image.process' ||
        capability === 'audio.music' ||
        (capability === 'image.generate' && !!channel(model)?.channel.protocol),
    )
  },
  prepareRequest: withDefaultVoice,
  settings,
  secrets: [
    {
      name: 'DASHSCOPE_API_KEY',
      title: '百炼 API Key',
      required: true,
      help: '密钥地域须与设置一致；连接测试仅检查是否填写，不验证账户权限或余额',
    },
  ],
  async test(ctx) {
    if (!ctx.secret('DASHSCOPE_API_KEY')?.trim())
      throw new ProviderError('auth', '请配置 DASHSCOPE_API_KEY')
    ctx.log('本地密钥配置已填写；未验证网络、鉴权、模型权限或余额，未调用计费接口')
  },
  // 兼容模式列表以对话模型为主；是否含图片 / 视频模型未在官方文档确证，先只覆盖对话
  remoteModelsScope: ['text.chat'],
  // 地域与业务空间影响列表域名与返回内容，都参与缓存键
  remoteModelsSettings: ['region', 'workspaceId'],
  listRemoteModels: listChannelModels(adapter),
})

export const bailianPlugin = providerPlugin(bailianProvider, [
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'dashscope-us.aliyuncs.com',
  '*.cn-beijing.maas.aliyuncs.com',
  '*.ap-southeast-1.maas.aliyuncs.com',
  '*.us-east-1.maas.aliyuncs.com',
  '*.oss-cn-shenzhen.aliyuncs.com',
  '*.oss-cn-beijing.aliyuncs.com',
  '*.oss-cn-shanghai.aliyuncs.com',
  '*.oss-cn-hangzhou.aliyuncs.com',
  '*.oss-ap-southeast-1.aliyuncs.com',
  '*.oss-us-east-1.aliyuncs.com',
  '*.oss-accelerate.aliyuncs.com',
  // 转售模型的结果由原厂商的域名提供，漏了就会在计费后下载不到。官方返回示例（2026-12-23 核对）：
  // https://docs.bailian.console.aliyun.com/zh/model-studio/ 下 kling-video-generation-api-reference、
  // kling-image-generation-api-reference、pixverse-text-to-video-api-reference、vidu-text-to-video-api-reference
  '*.klingai.com',
  '*.kechuangai.com',
  '*.pixverseai.cn',
  'prod-ss-vidu.s3.cn-northwest-1.amazonaws.com.cn',
])
