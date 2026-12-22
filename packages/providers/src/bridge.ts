/**
 * 把 modelbay 的平台适配器接成 Plein 的 Provider。
 *
 * 请求构造、响应解析、错误归类、模型声明、别名和默认值都在 modelbay。
 * 这里只处理宿主语义：设置与密钥表单、连接检查、画布里的模型 ID、插件权限清单。
 */
import {
  type AdapterContext,
  type AdapterRequest,
  type ModelDeclaration,
  modelVendor,
  type PlatformAdapter,
  toModelInfo,
} from 'modelbay'
import {
  definePlugin,
  defineProvider,
  defineServerPlugin,
  type ModelInfo,
  type ModelSpec,
  PLUGIN_API_VERSION,
  type ProviderContext,
  type ProviderDefinition,
  ProviderError,
  type ProviderModelCatalog,
  type ProviderRequest,
  type RemoteModel,
  type ServerPluginDefinition,
} from '@plein/plugin-sdk'
import { z } from 'zod'
import { registryFor } from './modelbay'

/** JSON Schema 里表示结构与校验的关键字；其余（title / description / labels / placeholder 等）算表单元信息。 */
const STRUCTURAL_KEYWORDS = new Set([
  '$ref',
  '$defs',
  '$schema',
  '$id',
  'type',
  'enum',
  'const',
  'items',
  'prefixItems',
  'properties',
  'required',
  'additionalProperties',
  'patternProperties',
  'propertyNames',
  'default',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'nullable',
  'readOnly',
  'writeOnly',
])

function metaOf(property: unknown): Record<string, unknown> | undefined {
  if (!property || typeof property !== 'object' || Array.isArray(property)) return
  const meta = Object.fromEntries(
    Object.entries(property).filter(([key]) => !STRUCTURAL_KEYWORDS.has(key)),
  )
  return Object.keys(meta).length ? meta : undefined
}

/**
 * 把声明里的 `optionsSchema`（JSON Schema）还原成 plein 的 zod 对象。
 *
 * zod 的 `fromJSONSchema` 不保留属性级元信息，而 plein 的设置页和运行时报错
 * （`modelOptionsProblem` 读 `shape[key].meta()?.title`）都依赖 title / description /
 * labels / placeholder 等，所以这里把每个属性上的元信息显式挂回。
 */
export function optionsFromSchema(schema: Record<string, unknown>): z.ZodObject {
  const base = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodObject
  const properties = (schema.properties ?? {}) as Record<string, unknown>
  const shape: Record<string, z.ZodType> = {}
  for (const [key, field] of Object.entries(base.shape)) {
    const meta = metaOf(properties[key])
    shape[key] = meta ? (field as z.ZodType).meta(meta) : (field as z.ZodType)
  }
  return base.extend(shape)
}

/** `toModelInfo` 的结果转成 plein 的 `ModelSpec`：JSON Schema 还原成 zod。 */
export function specFromInfo(info: ModelInfo): ModelSpec {
  const { optionsSchema, ...rest } = info
  return optionsSchema ? { ...rest, options: optionsFromSchema(optionsSchema) } : rest
}

/**
 * 渠道里的模型，按声明顺序，id 为渠道内模型 ID。没有 Plein 能力的声明（向量化、重排等）不进目录。
 * `accept` 按声明筛选宿主用不了的模型，不要按型号名判断。
 */
export function adapterModels(
  adapter: PlatformAdapter,
  channel: string,
  accept: (declaration: ModelDeclaration) => boolean = () => true,
): ModelSpec[] {
  return registryFor(adapter)
    .list(undefined, channel)
    .filter(accept)
    .map((declaration) => ({
      ...specFromInfo(
        toModelInfo(
          declaration,
          declaration.channels.find((item) => item.channel === channel),
        ),
      ),
      vendor: modelVendor(declaration).name,
    }))
    .filter((spec) => spec.capabilities.length > 0)
}

/** 平台官方的模型列表，设置页用它核对目录。 */
export const listChannelModels =
  (adapter: PlatformAdapter) =>
  async <S extends object>(ctx: ProviderContext<S>): Promise<RemoteModel[]> =>
    (await adapter.native!('listModels', {}, toAdapterContext(ctx))) as RemoteModel[]

/**
 * 宿主侧的 provider 定义。除下列字段外，`ProviderDefinition` 的其余字段
 * （`listRemoteModels`、`remoteModelsScope`、`remoteModelsSettings`、`limits`、`testScope`、
 * `test`、`lookup`、`idempotent`、`voiceClone`、`voiceDesign`、`credentialAlternatives`）
 * 原样挂到 provider 上。
 */
export interface AdapterProviderOptions<S extends z.ZodObject> extends Omit<
  ProviderDefinition<S>,
  'id' | 'title' | 'models' | 'modelCatalog' | 'submit' | 'poll' | 'cancel'
> {
  /** 默认取适配器的 `id` / `title` / `docsUrl`。 */
  id?: string
  title?: string
  /** 取哪个渠道的模型声明；默认适配器的第一个渠道。 */
  channel?: string
  /** 宿主受输入类型或使用场景限制时提供筛选后的声明。 */
  models?: ModelSpec[]
  /** 存量画布的模型引用可能与渠道 ID 不同，声明、别名和默认值用同一个映射。 */
  canvasId?(channelId: string): string
  /** 同步接口的平台没有任务可轮询：设为 false 时不暴露 `poll` / `cancel`。默认跟随适配器。 */
  poll?: boolean
  /**
   * 提交前的宿主校验（设置是否完整、模型身份是否仍有效、能力是否声明）。
   * 抛 `ProviderError` 即拒绝，不会联网。
   */
  beforeSubmit?(request: ProviderRequest, ctx: ProviderContext<z.output<S>>): void | Promise<void>
  /**
   * 交给适配器之前改写请求（宿主语义：某平台的某类能力忽略 plein 传入的 `extra` 之类）。
   * 在统一剥离 `callback_url` 之后调用，返回的请求才会提交。
   */
  prepareRequest?(request: ProviderRequest, ctx: ProviderContext<z.output<S>>): ProviderRequest
}

/** 请求里可能携带平台回调地址的几处位置：`input` 本身及其 `extra` / `options` / `parameters`。 */
const CALLBACK_HOLDERS = ['extra', 'options', 'parameters'] as const

function withoutCallback(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  if (!('callback_url' in value)) return value
  const { callback_url: _dropped, ...rest } = value as Record<string, unknown>
  return rest
}

/**
 * plein 宿主不需要平台回调（结果一律靠轮询取回），而协作文档里的 extra / options 可能被他人
 * 写入回调地址，把任务结果推到外部。所以桥接对所有平台统一剥离 `callback_url`。
 */
export function stripCallbackUrl(request: ProviderRequest): ProviderRequest {
  const input = request.input as Record<string, unknown> | undefined
  if (!input || typeof input !== 'object') return request
  let next: Record<string, unknown> = withoutCallback(input) as Record<string, unknown>
  for (const key of CALLBACK_HOLDERS) {
    const cleaned = withoutCallback(next[key])
    if (cleaned !== next[key]) next = { ...next, [key]: cleaned }
  }
  return next === input ? request : ({ ...request, input: next } as ProviderRequest)
}

/** Plein 的上下文字段派生自 AdapterContext，只有 `settings` 需要放宽成适配器接受的字典。 */
export function toAdapterContext<S extends object>(ctx: ProviderContext<S>): AdapterContext {
  return { ...ctx, settings: { ...(ctx.settings as Record<string, unknown>) } }
}

/**
 * modelbay 的文件输出是运行时无关的 `Uint8Array`；plein 服务端一直按 Node `Buffer`
 * 处理产物（落盘、base64），桥接时零拷贝地换成 `Buffer` 视图。
 */
function nodeBuffers<R>(result: R): R {
  const outputs = (result as { outputs?: unknown }).outputs
  if (!Array.isArray(outputs)) return result
  return {
    ...result,
    outputs: outputs.map((output: { type?: string; data?: Uint8Array }) =>
      output.type === 'file' && output.data && !Buffer.isBuffer(output.data)
        ? {
            ...output,
            data: Buffer.from(output.data.buffer, output.data.byteOffset, output.data.byteLength),
          }
        : output,
    ),
  }
}

/**
 * 只放行 `names` 里的密钥，其余返回 undefined。宿主沙箱遇到未声明的名字会抛错，
 * 而适配器会按名探测别名和命令行用的覆盖项，这些在 Plein 里都算未设置。
 */
function onlySecrets<C extends { secret(name: string): string | undefined }>(
  ctx: C,
  names: ReadonlySet<string>,
): C {
  return { ...ctx, secret: (name: string) => (names.has(name) ? ctx.secret(name) : undefined) }
}

export function adapterToProvider<S extends z.ZodObject>(
  adapter: PlatformAdapter,
  opts: AdapterProviderOptions<S>,
): ProviderDefinition<S> {
  const {
    id,
    title,
    channel,
    models,
    canvasId = (value) => value,
    poll,
    beforeSubmit,
    prepareRequest,
    ...host
  } = opts
  const channelId = channel ?? adapter.channels[0]
  if (!channelId) throw new Error(`适配器 ${adapter.id} 没有渠道`)
  const registry = registryFor(adapter)
  /** 目录里的模型 ID → 渠道内 ID；提交时换回渠道 ID，适配器不用再猜。 */
  const channelIds = new Map<string, string>()
  const specs = (models ?? adapterModels(adapter, channelId)).map((spec) => {
    const projected = canvasId(spec.id)
    channelIds.set(projected, spec.id)
    return { ...spec, id: projected }
  })
  const modelCatalog: ProviderModelCatalog = {
    resolve(raw) {
      if (channelIds.has(raw)) return raw
      // 同一声明在按量和套餐可以有不同 ID，只认确有当前渠道、且没被筛掉的模型。
      const declaration = (registry.resolve(`${channelId}:${raw}`) ?? registry.resolve(raw))
        ?.declaration
      if (!declaration) return
      const channel = declaration.channels.find((item) => item.channel === channelId)
      if (!channel) return
      const projected = canvasId(channel.id)
      return channelIds.has(projected) ? projected : undefined
    },
    defaultFor(capability) {
      const resolved = registry.defaultFor(capability, channelId)
      if (!resolved) return
      const projected = canvasId(resolved.channel.id)
      return channelIds.has(projected) ? projected : undefined
    },
  }
  const withPoll = (poll ?? true) && adapter.poll !== undefined
  const declared = new Set(host.secrets.map((secret) => secret.name))
  const scoped = <C extends ProviderContext<z.output<S>>>(ctx: C): C => onlySecrets(ctx, declared)
  const { test, listRemoteModels } = host
  const provider = defineProvider<S>({
    docsUrl: adapter.docsUrl,
    ...host,
    ...(test ? { test: (ctx: ProviderContext<z.output<S>>) => test(scoped(ctx)) } : {}),
    ...(listRemoteModels
      ? { listRemoteModels: (ctx: ProviderContext<z.output<S>>) => listRemoteModels(scoped(ctx)) }
      : {}),
    id: id ?? adapter.id,
    title: title ?? adapter.title,
    models: specs,
    async submit(request, ctx) {
      const model = channelIds.get(request.model)
      if (model === undefined)
        throw new ProviderError('invalid_input', `当前渠道未接入模型 ${request.model}`)
      await beforeSubmit?.(request, ctx)
      const prepared = prepareRequest
        ? prepareRequest(stripCallbackUrl(request), ctx)
        : stripCallbackUrl(request)
      return nodeBuffers(
        await adapter.submit(
          { ...prepared, model } as AdapterRequest,
          toAdapterContext(scoped(ctx)),
        ),
      )
    },
    ...(withPoll
      ? {
          poll: async (remoteId: string, ctx: ProviderContext<z.output<S>>) =>
            nodeBuffers(await adapter.poll!(remoteId, toAdapterContext(scoped(ctx)))),
        }
      : {}),
    ...(withPoll && adapter.cancel
      ? {
          cancel: (remoteId: string, ctx: ProviderContext<z.output<S>>) =>
            adapter.cancel!(remoteId, toAdapterContext(scoped(ctx))),
        }
      : {}),
  })
  return { ...provider, modelCatalog }
}

/**
 * 平台插件的清单从 Provider 派生，平台文件只写要访问的域名。
 * `version` 参与结果缓存键：改动会让已有结果全部失效并重新计费，只在输出语义变化时调整，
 * 不跟随插件 API 版本。
 */
export function providerPlugin<S extends z.ZodObject>(
  provider: ProviderDefinition<S>,
  network: string[],
  version = '0.1.0',
): ServerPluginDefinition {
  return defineServerPlugin(
    definePlugin({
      manifest: {
        id: provider.id,
        version,
        name: provider.title,
        engines: { plein: `^${PLUGIN_API_VERSION}` },
        contributes: { providers: [provider.id] },
        permissions: {
          network,
          secrets: provider.secrets.map((secret) => secret.name),
          assets: 'read',
        },
      },
    }),
    { providers: [provider] },
  )
}
