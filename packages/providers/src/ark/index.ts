import { type ProviderContext, ProviderError } from '@plein/plugin-sdk'
import type { AdapterContext, PlatformAdapter } from 'modelbay'
import { createArkAdapter, createArkPlanAdapter } from 'modelbay/ark'
import {
  nodeOptions,
  objectKey,
  referenceStorageHost,
  uploadReferenceVideo,
} from 'modelbay/ark/node'
import { z } from 'zod'
import {
  adapterModels,
  adapterToProvider,
  listChannelModels,
  providerPlugin,
  toAdapterContext,
} from '../bridge'
import { speechSettings } from '../doubao'
import { channelAdapter, registryFor } from '../modelbay'

const NETWORK = ['*.volces.com', '*.byteimg.com', '*.ibytedtos.com', '*.byteicdn.com']
/** plein 存量的参考视频对象前缀；生命周期策略按它配置。 */
const REFERENCE_KEY_PREFIX = 'plein/video-references'

const settings = z.object({
  referenceStorage: z
    .enum(['tos', 'oss', 'cos', 's3'])
    .default('tos')
    .meta({
      title: '视频参考存储',
      description: '仅本地参考视频需要；图片和音频参考直接随请求发送',
      labels: {
        tos: '火山引擎 TOS',
        oss: '阿里云 OSS',
        cos: '腾讯云 COS',
        s3: '自建 S3 兼容（RustFS / MinIO / SeaweedFS 等）',
      },
    }),
  referenceEndpoint: z.string().default('').meta({
    title: 'S3 兼容地址',
    description:
      '仅「自建 S3 兼容」填写，须为方舟能从公网访问的 https 地址，如 https://s3.example.com:9000',
  }),
  referencePathStyle: z.boolean().default(false).meta({
    title: '路径式访问',
    description: '仅「自建 S3 兼容」生效：桶名放在路径而不是域名里，RustFS / MinIO 通常需要开启',
  }),
  referenceBucket: z.string().default('').meta({
    title: '视频参考存储桶',
    description: '私有桶；上传至 plein/video-references/，建议为此前缀配置生命周期清理',
  }),
  referenceRegion: z.string().default('cn-beijing').meta({
    title: '视频参考存储地域',
    description:
      'TOS 如 cn-beijing；OSS 如 cn-hangzhou；COS 如 ap-guangzhou；自建服务一般为 us-east-1',
  }),
})
const planSettings = settings.extend(speechSettings.shape)

/** 给适配器注入 plein 的参考视频对象前缀（settings 表单不暴露这一项）。 */
function withKeyPrefix(adapter: PlatformAdapter): PlatformAdapter {
  const inject = <C extends { settings?: Record<string, unknown> }>(ctx: C): C => ({
    ...ctx,
    settings: { referenceKeyPrefix: REFERENCE_KEY_PREFIX, ...ctx.settings },
  })
  return {
    ...adapter,
    submit: (req, ctx) => adapter.submit(req, inject(ctx)),
    ...(adapter.native
      ? { native: (op, params, ctx) => adapter.native!(op, params, inject(ctx)) }
      : {}),
  }
}

/** 多个候选引用同一原件时共享上传和签名地址，失败则允许下次重新上传。 */
const uploadVideo: typeof uploadReferenceVideo = (ctx, file) => {
  const uploads = (ctx as AdapterContext & Pick<ProviderContext, 'referenceUploads'>)
    .referenceUploads
  if (!uploads) return uploadReferenceVideo(ctx, file)
  const key = objectKey(file.data, file.mime, REFERENCE_KEY_PREFIX)
  const existing = uploads.get(key)
  if (existing) return existing
  const pending = uploadReferenceVideo(ctx, file).catch((err) => {
    uploads.delete(key)
    throw err
  })
  uploads.set(key, pending)
  return pending
}

const options = { ...nodeOptions, uploadVideo }
const apiAdapter = withKeyPrefix(createArkAdapter(channelAdapter('ark').models, options))
const planAdapter = withKeyPrefix(createArkPlanAdapter(channelAdapter('ark-plan').models, options))

// Plein 不开放自定义模型。modelbay 用 custom- 开头的占位声明承载自填的 Endpoint ID，
// 没有可核对的参数和能力，声明里也没有专门的标记，只能按 ID 前缀排除。
const arkModels = (adapter: PlatformAdapter, channel: string) =>
  adapterModels(adapter, channel, (declaration) => !declaration.id.startsWith('custom-'))

// 存量画布里，套餐的图片和视频模型存的是按量 ID，换平台不用改模型参数。
function planCanvasId(id: string): string {
  const model = registryFor(planAdapter).resolve(`ark-plan:${id}`)?.declaration
  if (!model?.capabilities.some((cap) => cap === 'image.generate' || cap === 'video.generate'))
    return id
  return model.channels.find((item) => item.channel === 'ark')?.id ?? id
}

// 沿用 TOS 时期的密钥名，已有配置不用重填；S3 兼容存储也用这一对
const TOS_SECRETS = [
  { name: 'ARK_TOS_ACCESS_KEY', title: '存储 Access Key（视频参考）' },
  { name: 'ARK_TOS_SECRET_KEY', title: '存储 Secret Key（视频参考）' },
]

const PLAN_DIRECTORY_SECRETS = [
  {
    name: 'ARK_PLAN_ACCESS_KEY',
    title: '模型目录 Access Key（可选）',
    help: '自动获取套餐模型时使用，不用于生成或视频参考存储',
  },
  { name: 'ARK_PLAN_SECRET_KEY', title: '模型目录 Secret Key（可选）' },
]

export const arkProvider = adapterToProvider(apiAdapter, {
  id: 'volc/ark',
  channel: 'ark',
  models: arkModels(apiAdapter, 'ark'),
  // 「获取密钥」直达创建 API Key 的控制台页
  docsUrl: 'https://ark.volcengine.com/region:cn-beijing/apiKey',
  description: 'Doubao Seed 对话、Seedream 图片、Seedance 视频和 Seed Audio 配乐与音效',
  settings,
  pollable: (model, selected) =>
    selected ? selected === 'video.generate' : model.capabilities.includes('video.generate'),
  secrets: [{ name: 'ARK_API_KEY', title: '火山方舟 API Key', required: true }, ...TOS_SECRETS],
  remoteModelsScope: ['text.chat', 'image.generate', 'video.generate'],
  listRemoteModels: listChannelModels(apiAdapter),
  // 只查任务列表，不触发生成计费
  test: async (ctx) => {
    await apiAdapter.native!('listTasks', {}, toAdapterContext(ctx))
  },
})

export const arkPlanProvider = adapterToProvider(planAdapter, {
  id: 'volc/ark-plan',
  channel: 'ark-plan',
  // 套餐的文档入口是套餐概览页；适配器的 docsUrl 指向按量的模型列表
  docsUrl: 'https://docs.volcengine.com/docs/ark/agent-plan-personal-plan-overview?lang=zh',
  models: arkModels(planAdapter, 'ark-plan'),
  canvasId: planCanvasId,
  description:
    '套餐内置 Agent 对话、Seedream 图片、Seedance 视频、Seed Audio 配乐与音效、语音合成与识别；模型目录查询可选配 AK/SK',
  settings: planSettings,
  pollable: (model, selected) =>
    selected ? selected === 'video.generate' : model.capabilities.includes('video.generate'),
  defaultSpeechVoice: (_, settings) => settings.voice,
  secrets: [
    { name: 'ARK_AGENT_PLAN_API_KEY', title: 'Agent Plan 专属 API Key', required: true },
    ...PLAN_DIRECTORY_SECRETS,
    ...TOS_SECRETS,
  ],
  remoteModelsScope: ['text.chat', 'image.generate', 'video.generate'],
  listRemoteModels: listChannelModels(planAdapter),
  test: async (ctx) => {
    await planAdapter.native!('listTasks', {}, toAdapterContext(ctx))
  },
  // 宿主策略：套餐文本模型只给内置 Agent
  beforeSubmit(req) {
    if (req.capability === 'text.chat' && req.usage !== 'agent')
      throw new ProviderError('invalid_input', '套餐文本模型仅供 Plein 内置 Agent 使用')
  },
})

export { referenceStorageHost }

export const arkPlugin = providerPlugin(arkProvider, NETWORK)

export const arkPlanPlugin = providerPlugin(arkPlanProvider, [
  ...NETWORK,
  'openspeech.bytedance.com',
  'ark.cn-beijing.volcengineapi.com',
])
