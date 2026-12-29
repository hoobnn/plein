/**
 * Provider 协议。模型能力、输入输出、错误和参数约束来自 modelbay，这里按名字再导出。
 * 平台的设置表单、密钥表单、连接检查、限流和插件运行环境由 Plein 定义，
 * 内置平台与第三方插件子进程共用这份契约。
 */
import {
  type AdapterContext,
  type AdapterRequest,
  type Capability,
  type LoadedFile,
  type ModelInfo as SdkModelInfo,
  type ModelSpec as SdkModelSpec,
  NAMESPACED_ID,
  type PollResult,
  type RemoteModel,
  type SubmitResult,
  type VoiceCloneSpec,
  type VoiceDesignSpec,
} from 'modelbay'
import { z } from 'zod'
import type { AssetRef } from './ports'

export {
  Capability,
  type CapabilityInput,
  type CapabilityInputs,
  type ChatMessage,
  type ChatTool,
  type ChatToolCall,
  type LoadedFile,
  type MediaRequirement,
  type MediaRequirements,
  type ModelFeature,
  type ModelLimits,
  type PollResult,
  ProviderError,
  ProviderErrorCode,
  type ProviderErrorInfo,
  type ProviderOutput,
  type ProviderSocket,
  type ProviderUsage,
  type RemoteModel,
  type SpeechLimits,
  type SubmissionRecord,
  type SubmitResult,
  type TranscriptSegment,
  type VoiceCloneInput,
  type VoiceCloneSpec,
  type VoiceCloneState,
  type VoiceCreationResult,
  type VoiceDesignInput,
  type VoiceDesignSpec,
  type VoicePreset,
} from 'modelbay'

interface ModelOrigin {
  /** 研发厂商或系列（如「可灵」）。一个平台提供多家模型时，选择器按它分组。 */
  vendor?: string
  /** 只接受任务提示词、不能单独指定识别语言的模型。 */
  transcriptionLanguage?: false
}
export type ModelSpec = SdkModelSpec & ModelOrigin
export type ModelInfo = SdkModelInfo & ModelOrigin

export interface SecretSpec {
  /** 必须在插件清单 permissions.secrets 里声明 */
  name: string
  title: string
  required?: boolean
  help?: string
}

/** 模型 ID 是 Plein 平台内的 ID；只能提交平台声明过的模型，没有远端新模型的放行口。 */
export type ProviderRequest<C extends Capability = Capability> = Omit<
  AdapterRequest<C>,
  'native' | 'remoteOnly'
>

/**
 * Provider 拿到的运行环境，全部由宿主按插件清单的权限裁剪过：
 * fetch 只能访问声明过的域名，secret 只能读声明过的密钥。
 * 字段从适配器上下文派生，上游契约变化时在类型检查阶段暴露。
 */
export interface ProviderContext<S = Record<string, unknown>> extends Omit<
  AdapterContext,
  'settings' | 'files' | 'assets' | 'jobs' | 'hooks' | 'executor'
> {
  settings: S
  /** 同一次节点执行内共享的参考素材上传，宿主按平台、凭据和存储配置隔离。 */
  referenceUploads?: Map<string, Promise<string>>
  files: {
    /** 读取资产内容（如把参考图转成 base64 传给平台） */
    read(ref: AssetRef): Promise<LoadedFile>
  }
}

/** 平台目录的解析规则。内置平台由 modelbay 注册表提供，宿主不另行推断。 */
export interface ProviderModelCatalog {
  /** 把平台返回的 ID 或别名解析成目录里的模型 ID，未接入时不返回。 */
  resolve(id: string): string | undefined
  defaultFor(capability: Capability): string | undefined
}

/** 模型平台适配器 */
export interface ProviderDefinition<S extends z.ZodObject = z.ZodObject> {
  /** `vendor/name` */
  id: string
  title: string
  description?: string
  docsUrl?: string
  /** 非敏感配置：地域、Base URL 等；设置页按它生成表单 */
  settings: S
  secrets: SecretSpec[]
  /** 多种鉴权方式，任意一组密钥全部填写即满足条件；与 required 并用 */
  credentialAlternatives?: string[][]
  models: ModelSpec[]
  /** 没有提供时，远端 ID 按原样比对，默认模型取第一个可用的。 */
  modelCatalog?: ProviderModelCatalog
  /** 解析未指定的配音音色。null 表示必须选择音色，undefined 留给专用音色规则处理。 */
  defaultSpeechVoice?(model: ModelSpec, settings: z.output<S>): string | null | undefined
  /** 同时提供同步、异步接口的平台，只有异步模型才能人工挂回远端任务。 */
  pollable?(model: ModelSpec, capability?: Capability): boolean
  /**
   * 拉取平台官方模型列表（如 OpenAI 兼容的 GET /models）：设置页据此标出目录里可能已下线、
   * 无权限的模型，并列出尚未接入的 ID。列表不增加可用模型。拿不到列表的平台不实现，
   * 拉取失败不影响目录
   */
  listRemoteModels?(ctx: ProviderContext<z.output<S>>): Promise<RemoteModel[]>
  /** 列表结果覆盖哪些能力：目录里有、列表没返回的模型，只在这些能力下标为未列出。 */
  remoteModelsScope?: Capability[]
  /**
   * 影响远端列表请求的设置键（地域、Base URL、业务空间等）：这些值参与缓存键，
   * 改动后旧列表失效并自动重拉。不声明视为列表与设置无关
   */
  remoteModelsSettings?: readonly string[]
  /** 宿主按它限流（同一 Provider 的并发与每分钟请求数） */
  limits?: { concurrency?: number; requestsPerMinute?: number }
  /** 无免费鉴权探针的平台仅做本地配置检查，设置页需如实提示 */
  testScope?: 'connection' | 'configuration'
  /** “测试连接”：校验密钥与网络，失败时抛 ProviderError */
  test?(ctx: ProviderContext<z.output<S>>): Promise<void>
  submit(request: ProviderRequest, ctx: ProviderContext<z.output<S>>): Promise<SubmitResult>
  poll?(remoteId: string, ctx: ProviderContext<z.output<S>>): Promise<PollResult>
  cancel?(remoteId: string, ctx: ProviderContext<z.output<S>>): Promise<void>
  /**
   * 按幂等键（ctx.idempotencyKey）查提交过的任务：提交后没收到回应时宿主用它核查。
   * 找到返回远端任务 ID，查不到返回 null；查不了就抛错。
   * 查不到时只有同时声明了 idempotent 宿主才自动重新提交，否则仍交给用户核查。
   * 只有平台官方提供按客户端标识查询的接口时才实现
   */
  lookup?(
    idempotencyKey: string,
    ctx: ProviderContext<z.output<S>>,
  ): Promise<{ remoteId: string } | null>
  /**
   * 提交按 ctx.idempotencyKey 去重：同一个键重复提交不会产生第二个任务、不重复计费。
   * 只有平台官方承诺幂等时才声明；声明了，提交状态未知时宿主会用同一个键重新提交
   */
  idempotent?: boolean
  voiceClone?: VoiceCloneSpec<ProviderContext<z.output<S>>>
  voiceDesign?: VoiceDesignSpec<ProviderContext<z.output<S>>>
}

export function defineProvider<S extends z.ZodObject>(
  def: ProviderDefinition<S>,
): ProviderDefinition<S> {
  if (!NAMESPACED_ID.test(def.id)) throw new Error(`Provider id ${def.id} 应为 vendor/name`)
  const ids = new Set<string>()
  const secretNames = new Set(def.secrets.map((s) => s.name))
  if (
    def.credentialAlternatives?.some(
      (group) => group.length === 0 || group.some((name) => !secretNames.has(name)),
    )
  )
    throw new Error(`Provider ${def.id} 的鉴权组必须引用已声明的密钥且不能为空`)
  for (const m of def.models) {
    if (ids.has(m.id)) throw new Error(`Provider ${def.id} 的模型 ${m.id} 重复`)
    if (m.capabilities.length === 0) {
      throw new Error(`Provider ${def.id} 的模型 ${m.id} 没有声明能力`)
    }
    ids.add(m.id)
  }
  if (!def.settings.safeParse({}).success)
    throw new Error(`Provider ${def.id} 的设置项需要都有默认值`)
  return def
}

export function providerConfigured(
  def: ProviderDefinition,
  secrets: Record<string, string>,
): boolean {
  return (
    def.secrets.every((s) => !s.required || Boolean(secrets[s.name]?.trim())) &&
    (!def.credentialAlternatives ||
      def.credentialAlternatives.some(
        (group) => group.length > 0 && group.every((name) => Boolean(secrets[name]?.trim())),
      ))
  )
}

/** Provider 的可序列化描述，供设置页使用 */
export interface ProviderDescriptor {
  id: string
  title: string
  description?: string
  docsUrl?: string
  testScope?: 'connection' | 'configuration'
  /** 是否实现了官方模型列表拉取；设置页据此显示「刷新模型列表」 */
  supportsRemoteModels?: boolean
  /** 列表中未返回的模型仅在这些能力下标记为未列出 */
  remoteModelsScope?: Capability[]
  settingsSchema: Record<string, unknown>
  secrets: SecretSpec[]
  /** 任选一组的鉴权约束：组内密钥需同时填写，组与组之间任选其一 */
  credentialAlternatives?: string[][]
  models: ModelInfo[]
  /** 支持声音复刻时的表单说明 */
  voiceClone?: Pick<
    VoiceCloneSpec<never>,
    'voiceId' | 'hint' | 'customId' | 'promptSample' | 'previewModel' | 'sample'
  >
  voiceDesign?: Omit<VoiceDesignSpec<never>, 'design'>
  plugin: string
}

/** 没有远端 test 实现时只能检查配置，不能因缺省描述而声称验证了连接。 */
export function providerTestScope(def: {
  test?: unknown
  testScope?: 'connection' | 'configuration'
}): 'connection' | 'configuration' {
  return typeof def.test === 'function' && def.testScope !== 'configuration'
    ? 'connection'
    : 'configuration'
}

export function describeProvider(def: ProviderDefinition, plugin: string): ProviderDescriptor {
  return {
    id: def.id,
    title: def.title,
    description: def.description,
    docsUrl: def.docsUrl,
    testScope: providerTestScope(def),
    ...(def.listRemoteModels
      ? { supportsRemoteModels: true, remoteModelsScope: def.remoteModelsScope ?? [] }
      : {}),
    settingsSchema: z.toJSONSchema(def.settings, { io: 'input', unrepresentable: 'any' }) as Record<
      string,
      unknown
    >,
    secrets: def.secrets,
    credentialAlternatives: def.credentialAlternatives,
    models: def.models.map(({ options, ...m }) =>
      options
        ? {
            ...m,
            optionsSchema: z.toJSONSchema(options, {
              io: 'input',
              unrepresentable: 'any',
            }) as Record<string, unknown>,
          }
        : m,
    ),
    ...(def.voiceClone
      ? {
          voiceClone: {
            voiceId: def.voiceClone.voiceId,
            hint: def.voiceClone.hint,
            customId: def.voiceClone.customId,
            promptSample: def.voiceClone.promptSample,
            previewModel: def.voiceClone.previewModel,
            ...(def.voiceClone.sample ? { sample: def.voiceClone.sample } : {}),
          },
        }
      : {}),
    ...(def.voiceDesign
      ? {
          voiceDesign: {
            voiceId: def.voiceDesign.voiceId,
            hint: def.voiceDesign.hint,
            maxPromptLength: def.voiceDesign.maxPromptLength,
            maxPreviewLength: def.voiceDesign.maxPreviewLength,
            image: def.voiceDesign.image,
          },
        }
      : {}),
    plugin,
  }
}
