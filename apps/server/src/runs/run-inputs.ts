import { modelEntry } from './models'
import { checkModelInputs } from './input-validation'
import { cacheParams, runCache } from './cache-key'
import {
  boundReferenceTokens,
  referenceBindings,
  referenceLabelStyle,
  referenceNumbering,
  type ReferenceIdentity,
  type ReferenceLabelStyle,
  videoReferencePrompt,
  videoTaskOverrides,
  executionOf,
  CompositionSourceRef,
  type NodeDefinition,
  type NodeOutputs,
  parseModelRef,
  type PortValue,
  ProviderError,
  resolveParams,
} from '@plein/plugin-sdk'
import {
  appliedPresetImages,
  imageProcessParams,
  SEQUENCE_TYPE,
  findMentions,
  hasVoice,
  voiceOf,
} from '@plein/nodes'
import {
  type CanvasElement,
  currentResult,
  inputEdges,
  type PleinDoc,
  isGenerationOrigin,
} from '@plein/doc'
import {
  type InputUnsentReference,
  type InputValue,
  type PreparedInput,
  type InputIssue,
  PREPARED_INPUT_VERSION,
} from '@plein/protocol'
import { type PluginHost } from '../plugins/host'
import { resolveCallModel } from '../plugins/call-model'
import { NodeRunError } from '../plugins/provider-protocol'
import { type AppliedMentions, applyMentions, boundMedia, mentionTargets } from './mentions'
import {
  briefFamily,
  briefMaterials,
  briefTask,
  buildReferenceBrief,
  promptLengthHint,
} from './reference-brief'
import {
  type BoundReference,
  type ReferenceImage,
  type ReferenceMedia,
  mergeBindingParams,
  resolveBoundReference,
} from './reference-tokens'
import { executionEdgeAllowed, toPortValue } from './graph'

import { continuationInputs } from './continuation-inputs'
import { includePresetImages } from './preset-images'
import { applyCreativeInputs } from './creative-inputs'
import { referencePreview, type ReferencePreview } from './reference-preview'
import { mediaRequirementIssues } from './media-requirements'
import { SequenceMediaChecks } from './sequence-media'
import { type JobRow } from './store'
/** 有专用素材写法的平台，对应提示词换算的目标 */
const PROMPT_PLATFORMS: Partial<
  Record<ReferenceLabelStyle, Parameters<typeof videoReferencePrompt>[1]>
> = {
  'ark-video': 'ark',
  'minimax-video': 'minimax',
  'bailian-video': 'bailian',
  'happyhorse-video': 'happyhorse',
  'kling-video': 'kling',
}
/** 就地计算纯上游节点的最大递归深度（防环） */
const MAX_DEPTH = 8
/** 同步检查，避免任务跨过协作端文档升级后继续提交。 */
export function assertRunWritable(doc: PleinDoc) {
  if (doc.readOnly)
    throw new NodeRunError('invalid_input', '文档版本高于当前客户端，只能只读打开，不能生成')
}

/** 运行前准备好的输入；缓存键、实际输入预览和提交都由它算出 */
export interface Prepared {
  def?: NodeDefinition
  params: Record<string, unknown> | undefined
  inputs: Record<string, PortValue[]>
  /** @ 引用的实际用法、降级提示与阻断原因；节点没有声明时为空 */
  mentions?: Pick<AppliedMentions, 'details' | 'notices' | 'blocked'>
  /** 每个输入值对应的上游结果；按值保留，避免同一节点的多个输出端口相互覆盖 */
  origins?: WeakMap<PortValue, Origin>
  /** 面板权威参考素材、未送入原因与原文引用范围 */
  references?: ReferencePreview
}

interface Origin {
  resultId: string
  runId: string
}

interface InputTrace {
  origins: WeakMap<PortValue, Origin>
  /** 写回前复核时，记下读过结果的节点，包括暂时还没有候选的软依赖。 */
  resultReads?: Set<string>
}

/** 检查一个节点得到的东西：实际输入摘要、收集到的输入值与迁移后的参数 */
export interface Inspection {
  input: PreparedInput
  inputs: Record<string, PortValue[]>
  params: Record<string, unknown>
  /**
   * 某次任务的结果是否按这份输入生成：缓存键一致（任务写回的参数不计入，
   * 无前缀的旧键按旧算法比，与 isFresh 相同）；准备不过去时总是 false
   */
  matches(job: Pick<JobRow, 'cache_key' | 'cache_omit'>): boolean
}

/** 输入里的长文本在实际输入摘要里只留开头 */
const TEXT_PREVIEW = 2_000

/** 输入预览、费用检查、执行和恢复共用一份输入解释。这里不持有队列或数据库连接。 */
export class RunInputs {
  constructor(private readonly host: PluginHost) {}

  /**
   * 准备节点的输入并整理成摘要，不调用付费生成。
   * 准备不过去时仍从这份文档给出部分摘要，不给 inputHash，也不匹配任何任务。
   * 修改方案传入的是文档副本，不能重新打开原画布来取得失败摘要
   */
  async inspect(
    doc: PleinDoc,
    el: CanvasElement,
    ownerId: string,
    signal: AbortSignal,
    canvasId?: string,
  ): Promise<Inspection> {
    let prepared: Prepared
    try {
      prepared = await this.prepare(doc, el, ownerId, signal, canvasId)
    } catch (err) {
      if (!(err instanceof NodeRunError)) throw err
      const def = el.nodeType
        ? this.host.registry.nodeForRun(el.nodeType, el.nodeVersion)?.def
        : undefined
      let partial: Prepared = { def, params: el.params, inputs: {} }
      // 配音的上游只提供台词。即使台词还没生成，角色音色和平台默认音色也已经可以确认。
      if (def?.capability === 'audio.speech' && err.code === 'missing_input') {
        try {
          partial = await this.resolveInputs(
            doc,
            el,
            ownerId,
            signal,
            canvasId,
            {},
            { origins: new WeakMap() },
          )
        } catch (issue) {
          if (!(issue instanceof NodeRunError)) throw issue
          partial.mentions = {
            details: [],
            notices: [],
            blocked: [{ code: 'prepare_failed', message: issue.message }],
          }
        }
      }
      const { inputHash: _, ...base } = this.summarize(el, partial)
      const references = referencePreview({
        doc,
        el,
        def,
        params: el.params ?? {},
        inputs: {},
        referenceLimit: this.resolveModel(el.params?.model)?.limit,
      })
      return {
        input: {
          ...base,
          ...references,
          status: 'unprepared',
          blocked: [{ code: 'prepare_failed', message: err.message }, ...base.blocked],
        },
        inputs: {},
        params: el.params ?? {},
        matches: () => false,
      }
    }
    return {
      input: this.summarize(el, prepared),
      inputs: prepared.inputs,
      params: this.latestParams(el, prepared) ?? {},
      matches: (job) => this.keyMatches(el, prepared, job),
    }
  }
  /** 把准备结果整理成给人看、也存进执行记录的实际输入 */
  summarize(el: CanvasElement, p: Prepared): PreparedInput {
    const def = p.def
    const params = this.latestParams(el, p) ?? {}
    const promptKey = ['prompt', 'text'].find((k) => typeof params[k] === 'string')
    const upstreamText = (p.inputs[promptKey ?? 'prompt'] ?? []).flatMap((v) =>
      v.type === 'text' ? [v.text] : v.type === 'json' ? [JSON.stringify(v.value)] : [],
    )
    let prompt = promptKey
      ? [String(params[promptKey]).trim(), upstreamText.join('\n').trim()]
          .filter(Boolean)
          .join('\n\n')
      : undefined
    if (def?.capability === 'video.generate' && prompt && params.mode === 'reference') {
      const target = parseModelRef(String(params.model ?? ''))
      const style = referenceLabelStyle(def.capability, target?.provider, target?.model)
      // 没有专用写法的平台保留原文；其余与适配器提交时用同一套换算
      const platform = PROMPT_PLATFORMS[style]
      if (platform) prompt = videoReferencePrompt(prompt, platform)
    }
    const shown: Record<string, unknown> = {
      ...cacheParams(params),
      ...(def?.capability === 'video.generate' ? videoTaskOverrides(params) : {}),
    }
    for (const k of [
      promptKey,
      'usedRefs',
      'requiredRefs',
      'referenceImagePicks',
      'referenceBindings',
      'continuesFrom',
      'shotPresets',
      'voice',
    ])
      if (k) delete shown[k]
    const voice = voiceOf(params)
    const model = this.resolveModel(params.model)
    const price = model ? modelEntry(this.host, model.ref)?.spec?.price : undefined
    const limit = model?.limit
    if (
      model?.defaultResolution &&
      (def?.capability === 'image.generate' || def?.capability === 'video.generate') &&
      !params.resolution
    )
      shown.resolution = `${model.defaultResolution}（模型默认）`
    const blocked = dedupeIssues([...(p.mentions?.blocked ?? [])])
    // 等待上游时也能确定这类错误，不能让清单为无法运行的目标先生成参考素材。
    if (def?.capability && params.model === '') {
      blocked.push({
        code: 'prepare_failed',
        message: `还没选「${def.title}」用的模型，请在节点上选择`,
      })
    } else if (def?.capability && model) {
      try {
        resolveCallModel(this.host.registry, def.capability, model.ref)
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        blocked.push({ code: 'prepare_failed', message: error.message })
      }
    }
    const promptLimit = model?.promptLimit
    if (promptLimit !== undefined && prompt && prompt.length > promptLimit) {
      blocked.push({
        code: 'prepare_failed',
        message: `最终提示词 ${prompt.length} 字符，超过模型上限 ${promptLimit} 字符（超出 ${prompt.length - promptLimit} 字符）。限制包含自动生成的素材说明、节点正文、上游文本及分隔符，请在「实际输入」查看并缩短相关内容。`,
      })
    }
    return {
      v: PREPARED_INPUT_VERSION,
      nodeId: el.id,
      nodeType: el.nodeType!,
      ...(def ? { nodeVersion: el.nodeVersion ?? def.version } : {}),
      preparedAt: Date.now(),
      status: blocked.length ? 'blocked' : 'ready',
      capability: def?.capability,
      ...(model
        ? {
            model: {
              ref: model.ref,
              provider: model.provider,
              title: model.title,
              ...(model.version ? { version: model.version } : {}),
            },
          }
        : {}),
      ...(limit === undefined ? {} : { referenceLimit: limit }),
      ...(price ? { price: { amount: price.amount, currency: price.currency } } : {}),
      ...(prompt === undefined ? {} : { prompt }),
      ...(promptLimit === undefined ? {} : { promptLimit }),
      params: shown,
      inputs: Object.fromEntries(
        Object.entries(p.inputs).map(([port, values]) => [
          port,
          values.map((v) => inputValue(v, p.origins?.get(v))),
        ]),
      ),
      refs: p.mentions?.details ?? [],
      ...p.references,
      ...(def?.capability === 'audio.speech' && hasVoice(voice)
        ? { voice: { provider: voice.provider, voiceId: voice.voiceId } }
        : {}),
      notices: dedupeIssues([
        ...(p.mentions?.notices ?? []),
        ...((def?.capability === 'audio.transcribe' || def?.capability === 'audio.music') && model
          ? [
              {
                code: 'model_access_unverified' as const,
                message: `${def.capability === 'audio.transcribe' ? '语音识别' : '配乐生成'}模型 ${model.title} 的当前账户权限尚未验证；配置或连接检查不能证明该模型可用。执行可能计费。`,
              },
            ]
          : []),
      ]),
      blocked,
      inputHash: this.cacheFor(el, p).key(),
    }
  }

  /**
   * 节点选的模型（不替用户挑，没选时为空），带上参考图上限、平台声明的模型版本和平台插件版本，
   * 供预览和缓存键用
   */
  private resolveModel(model: unknown) {
    if (typeof model !== 'string' || !model) return undefined
    const { provider, entry, spec } = modelEntry(this.host, model) ?? {}
    return {
      ref: model,
      provider: provider ?? '',
      title: spec?.title ?? model,
      version: spec?.version,
      limit: spec?.limits?.references?.max,
      promptLimit: spec?.limits?.promptMaxLength,
      defaultResolution: spec?.limits?.defaultResolution,
      plugin: entry ? this.host.registry.plugin(entry.plugin)?.manifest.version : undefined,
    }
  }

  /** 收集输入、展开 @ 引用；执行和判断缓存都用它，保证两边算的是同一份东西 */
  async prepare(
    doc: PleinDoc,
    el: CanvasElement,
    ownerId: string,
    signal: AbortSignal,
    canvasId?: string,
    resultReads?: Set<string>,
  ): Promise<Prepared> {
    const trace: InputTrace = { origins: new WeakMap(), resultReads }
    const collected = await this.collectInputs(
      doc,
      el.id,
      ownerId,
      signal,
      0,
      trace,
      false,
      canvasId,
    )
    return this.resolveInputs(doc, el, ownerId, signal, canvasId, collected, trace)
  }

  private async resolveInputs(
    doc: PleinDoc,
    el: CanvasElement,
    ownerId: string,
    signal: AbortSignal,
    canvasId: string | undefined,
    collected: Record<string, PortValue[]>,
    trace: InputTrace,
  ): Promise<Prepared> {
    const { origins } = trace
    const def = this.host.registry.nodeForRun(el.nodeType!, el.nodeVersion)?.def
    if (!def) return { def, params: el.params, inputs: collected, origins }
    const spec = modelEntry(this.host, el.params?.model)?.spec
    const limits = spec?.limits
    const continuation = continuationInputs(doc, el, def, collected, trace.resultReads)
    // 标记用户写下的编号，避免把资产卡展开后由宿主生成的编号当成旧画布引用。
    let referencePrompt = String(el.params?.prompt ?? '')
    const referenceMode =
      def.capability === 'image.generate' ||
      (def.capability === 'video.generate' && el.params?.mode === 'reference')
    // 未解析来源（跨画布失效标记、元素已删除）的持久绑定：任何会消费 @ 的能力都不能把它
    // 当成普通 @ 去解析目标画布的同名素材。先占位，准备完再恢复可读原名并说明未送入。
    const staleRefs: Array<{
      name: string
      source?: string
      assetId?: string
      sourcePort?: string
      type?: ReferenceIdentity['type']
    }> = []
    const connectedSources = new Set(
      [...doc.edges()].filter((edge) => edge.to[0] === el.id).map((edge) => edge.from[0]),
    )
    /**
     * 未连线普通素材的持久绑定：按 binding.source 的 id 直接把命中交给 applyMentions 的
     * 原生排序 / 平台限额 / 拒绝流程，不再按名称回去解析（后来出现同名素材也不会替换）。
     * 已连线的素材继续走原有输入身份，不重复算成 @ 来源。
     */
    // 全局唯一的标记序号：两段各自从 0 开始会串用同一份持久身份。
    const markers = new Map<number, { name: string; params: Record<string, unknown> }>()
    let markerSeq = 0
    const mark = (text: string, token: { start: number; end: number }) => {
      const index = markerSeq++
      const marker = `\uE000${index}\uE001`
      return { index, text: text.slice(0, token.start) + marker + text.slice(token.end) }
    }
    const boundHits = new Map<number, { name: string; elementId: string }>()
    const standaloneHit = (name: string, params: Record<string, unknown>) => {
      const elementId = boundMedia(doc, referenceBindings(params)[name])
      if (elementId && !connectedSources.has(elementId)) return { name, elementId }
    }
    /**
     * 持久绑定 token 的占位：参考模式全部遮蔽后按输出口还原；普通文本/视觉能力只遮蔽
     * 「按来源 id 已核验的未连线独立素材」，其余普通 @ 仍按原有名字语义。失效 token 单独记。
     */
    const invalidRefs: Array<{ name: string }> = []
    const maskBound = (text: string, params: Record<string, unknown>) => {
      if (!text.includes('@')) return text
      let out = text
      for (const token of [...boundReferenceTokens(text, params)].reverse()) {
        const binding = referenceBindings(params)[token.name]
        if (!referenceMode) {
          if (!binding?.source) continue
          const source = doc.get(binding.source)
          if (!source) {
            const index =
              staleRefs.push({
                name: token.name,
                source: binding.source,
                assetId: binding.assetId,
                sourcePort: binding.sourcePort,
                type: binding.type,
              }) - 1
            out = out.slice(0, token.start) + `\uE002${index}\uE003` + out.slice(token.end)
            continue
          }
          const media =
            source.kind === 'image' || source.kind === 'video' || source.kind === 'audio'
          // 资产卡/节点按原有名字语义，不走独立素材身份。
          if (!media) continue
          const hit = standaloneHit(token.name, params)
          if (hit) {
            const marked = mark(out, token)
            markers.set(marked.index, { name: token.name, params })
            boundHits.set(marked.index, hit)
            out = marked.text
            continue
          }
          const matches =
            !!source.assetId &&
            binding.type === source.kind &&
            (!binding.sourcePort || binding.sourcePort === source.kind)
          // 已连线且输出身份匹配：素材已由连线送入，仍遮住 token 避免按同名重新解析；
          // 不再额外注入命中，避免重复。
          if (connectedSources.has(source.id) && matches) {
            const marked = mark(out, token)
            markers.set(marked.index, { name: token.name, params })
            out = marked.text
            continue
          }
          // 其余（错误类型/输出口、缺资产）明确未送入，保留可读 @ 名称。
          const index = invalidRefs.push({ name: token.name }) - 1
          out = out.slice(0, token.start) + `\uE004${index}\uE005` + out.slice(token.end)
          continue
        }
        const hit = standaloneHit(token.name, params)
        const marked = mark(out, token)
        markers.set(marked.index, { name: token.name, params })
        if (hit) boundHits.set(marked.index, hit)
        out = marked.text
      }
      return out
    }
    if (referenceMode) referencePrompt = maskBound(referencePrompt, el.params ?? {})
    const referenceParams: Record<string, unknown> = { ...el.params }
    if (referenceMode) referenceParams.prompt = referencePrompt
    else {
      // applyMentions 会消费所有顶层字符串参数（prompt / system / text…）：和它逐键对齐，
      // 没有 prompt 字段也不凭空补一个空值。
      for (const [key, value] of Object.entries(el.params ?? {})) {
        if (typeof value !== 'string' || !value.includes('@')) continue
        const masked = maskBound(value, el.params ?? {})
        if (masked !== value) referenceParams[key] = masked
      }
    }
    // 上游也在展开 @ 之前标记原始绑定；后面只还原这些位置，不扫描新生成的编号。
    for (const item of continuation.inputs.prompt ?? []) {
      if (item.type !== 'text') continue
      // 上游文本引用来自它自己的元素：失效/跨画布保护绑定也记在那里。
      const source =
        'source' in item && typeof item.source === 'string' ? doc.get(item.source) : undefined
      const params = source?.params
        ? mergeBindingParams(source.params, el.params)
        : (el.params ?? {})
      item.text = maskBound(item.text, params)
    }
    const referenceElement = { ...el, params: referenceParams }
    const {
      params,
      inputs: mentioned,
      details,
      notices,
      blocked,
    } = await applyMentions(
      doc,
      referenceElement,
      def,
      continuation.inputs,
      // @ 引用是软依赖：卡片的参考图节点还没结果（生成失败、被审核拦下）时仅保留引用名称，不追加文字设定
      (id) => this.collectInputs(doc, id, ownerId, signal, 0, trace, true, canvasId),
      limits?.references?.max,
      async (assetId) => {
        if (this.host.assetInfo(ownerId, assetId)?.kind !== 'image') return false
        try {
          await this.host.verifyAsset(ownerId, assetId)
          return true
        } catch {
          return false
        }
      },
      limits?.referenceMedia ?? { video: 0, audio: 0 },
      // 对话模型只有自己声明了 vision（支持看图）才把 @ 引用的图并进 images
      {
        acceptsImages: spec?.features?.includes('vision') === true,
        providerTitle: (provider) => this.host.registry.providers.get(provider)?.def.title,
        boundHits,
      },
    )
    if (continuation.issue) blocked.push(continuation.issue)
    // 未命中 @ 时，返回的对象可能仍是连线输入。预设图片不能混进连线来源。
    const candidates = appliedPresetImages(el.params, def.capability)
    const inputs = candidates.length ? { ...mentioned } : mentioned
    const presetImages = candidates.length
      ? await includePresetImages({
          host: this.host,
          ownerId,
          def,
          images: candidates,
          referenceMode,
          inputs,
          limit: limits?.references?.max,
          vision: spec?.features?.includes('vision') === true,
          notices,
          blocked,
        })
      : undefined
    if (!referenceMode && markers.size) {
      // 非编号能力保持可读文本：持久身份只决定送哪张素材，不写入平台编号。
      const restoreBound = (text: string) =>
        text.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => {
          const marked = markers.get(Number(index))
          return marked ? marked.name : ''
        })
      for (const [key, value] of Object.entries(params))
        if (typeof value === 'string' && value.includes('\uE000')) params[key] = restoreBound(value)
      for (const item of continuation.inputs.prompt ?? [])
        if (item.type === 'text') item.text = restoreBound(item.text)
      for (const item of inputs.prompt ?? [])
        if (item.type === 'text') item.text = restoreBound(item.text)
    }
    if (!referenceMode && invalidRefs.length) {
      const restoreInvalid = (text: string) =>
        text.replace(
          /\uE004(\d+)\uE005/g,
          (_match, index: string) => `@${invalidRefs[Number(index)]?.name ?? ''}`,
        )
      for (const [key, value] of Object.entries(params))
        if (typeof value === 'string' && value.includes('\uE004'))
          params[key] = restoreInvalid(value)
      for (const item of continuation.inputs.prompt ?? [])
        if (item.type === 'text') item.text = restoreInvalid(item.text)
      for (const item of inputs.prompt ?? [])
        if (item.type === 'text') item.text = restoreInvalid(item.text)
      for (const name of new Set(invalidRefs.map((ref) => ref.name)))
        notices.push({
          code: 'stale_binding',
          message: `引用 @${name} 的类型或输出口与来源不符，本次没有送入；请重新选择素材`,
        })
    }
    const staleUnsents: Array<InputUnsentReference & { identity?: string }> = []
    if (!referenceMode && staleRefs.length) {
      const restoreStale = (text: string) =>
        text.replace(
          /\uE002(\d+)\uE003/g,
          (_match, index: string) => `@${staleRefs[Number(index)]?.name ?? ''}`,
        )
      for (const [key, value] of Object.entries(params))
        if (typeof value === 'string' && value.includes('\uE002')) params[key] = restoreStale(value)
      for (const item of continuation.inputs.prompt ?? [])
        if (item.type === 'text') item.text = restoreStale(item.text)
      for (const item of inputs.prompt ?? [])
        if (item.type === 'text') item.text = restoreStale(item.text)
      const message = (name: string) =>
        `引用 @${name} 的来源不在当前画布（复制时未带入或已删除），本次没有送入；请重新选择素材`
      // 同一失效绑定身份（来源 + 输出口 + 媒体类型 + 资产）与原因只报一次；
      // 不同来源、端口、类型或资产仍是独立引用，各自保留位置证据。
      const seen = new Set<string>()
      for (const ref of staleRefs) {
        // 身份字段可能含分隔符，用 JSON 序列化保证不碰撞。
        const key = JSON.stringify([
          ref.source ?? '',
          ref.sourcePort ?? '',
          ref.type ?? '',
          ref.assetId ?? '',
        ])
        if (seen.has(key)) continue
        seen.add(key)
        notices.push({ code: 'stale_binding', message: message(ref.name) })
        staleUnsents.push({
          ...(ref.source ? { elementId: ref.source } : {}),
          ...(ref.assetId ? { assetId: ref.assetId } : {}),
          name: ref.name,
          reason: 'stale_binding',
          message: message(ref.name),
          origins: ['binding'],
          identity: JSON.stringify([ref.sourcePort ?? '', ref.type ?? '']),
        })
      }
    }
    if (referenceMode) {
      // 名称绑定、旧 @imageN 与 @ 引用共用同一份编号：编号顺序就是最终送入的顺序。
      const model = parseModelRef(String(params.model ?? ''))
      const style = referenceLabelStyle(def.capability, model?.provider, model?.model)
      const imagePort = def.capability === 'image.generate' ? 'references' : 'images'
      const images = (inputs[imagePort] ?? []).filter(
        (item): item is ReferenceImage => item.type === 'image',
      )
      const numbering = referenceNumbering(style, images)
      const others = Object.values(inputs)
        .flat()
        .filter((item): item is ReferenceMedia => item.type === 'video' || item.type === 'audio')
      // 只在最终送入的素材里找：连着但没送入、或素材被换掉，都算对不上。
      const media = [...images, ...others]
      // 残留绑定的判定：元素已被删除，或既没连到这个节点也没被 @ 引用。
      const connected = new Set<string>()
      for (const edge of doc.edges()) if (edge.to[0] === el.id) connected.add(edge.from[0])
      const mentioned = new Set<string>()
      for (const m of findMentions(String(el.params?.prompt ?? ''), mentionTargets(doc)))
        if (m.id) mentioned.add(m.id)
      const isStale = (binding: ReferenceIdentity) => {
        const source = binding.source
        if (!source) return false
        if (!doc.has(source)) return true
        return !connected.has(source) && !mentioned.has(source)
      }
      const droppedByLimit = new Set(
        details.flatMap((detail) =>
          detail.reason === 'over_limit' && detail.elementId ? [detail.elementId] : [],
        ),
      )
      const resolveOne = (name: string, params: Record<string, unknown> = el.params ?? {}) =>
        resolveBoundReference({
          name,
          params,
          media,
          imageLabel: numbering.label,
          isStale,
          mediaSupported: (kind) => kind === 'image' || (limits?.referenceMedia?.[kind] ?? 0) > 0,
          dropped: (binding) => {
            if (!binding.source || !droppedByLimit.has(binding.source)) return false
            const element = doc.get(binding.source)
            if (!element?.assetId) return false
            if (element.kind !== 'image' && element.kind !== 'video' && element.kind !== 'audio')
              return false
            if (binding.type !== element.kind) return false
            // 只有这条 token 自己的有效普通素材身份才享受限额豁免，别的 token / 错口不能代领。
            if (binding.sourcePort && binding.sourcePort !== element.kind) return false
            return true
          },
        })
      const report = (result: BoundReference, name: string) => {
        if (result.error) blocked.push({ code: 'prepare_failed', message: result.error })
        else if (result.stale)
          notices.push({
            code: 'stale_binding',
            message: `残留绑定 @${name} 已忽略（元素已删除，或既未连线也未被 @ 引用）`,
          })
      }
      const resolveMarkers = (text: string) =>
        text.replace(/\uE000(\d+)\uE001/g, (match, index: string) => {
          const marked = markers.get(Number(index))
          if (!marked) return match
          const result = resolveOne(marked.name, marked.params)
          report(result, marked.name)
          return result.text
        })
      params.prompt = resolveMarkers(String(params.prompt ?? ''))
      for (const item of continuation.inputs.prompt ?? [])
        if (item.type === 'text') item.text = resolveMarkers(item.text)
    }

    applyCreativeInputs(params, el.params?.creative, def.capability, spec, notices)
    // 角色卡和显式音色都已解析。继承平台设置时，在预览、冻结和计算缓存键之前确定最终音色。
    if (def.capability === 'audio.speech' && !hasVoice(voiceOf(params))) {
      const selected = modelEntry(this.host, params.model)
      const platform = selected?.entry?.def
      if (selected?.spec && platform?.defaultSpeechVoice) {
        const settings = platform.settings.safeParse(
          this.host.configs.get(selected.provider).settings,
        )
        if (settings.success) {
          const voiceId = platform.defaultSpeechVoice(selected.spec, settings.data)
          if (voiceId) params.voice = { provider: selected.provider, voiceId }
          else if (voiceId === null)
            blocked.push({
              code: 'prepare_failed',
              message: `${selected.spec.title} 没有可用的默认音色，请选择音色或填写音色 ID`,
            })
        } else
          blocked.push({
            code: 'prepare_failed',
            message: `${platform.title} 平台设置不正确，请检查默认音色`,
          })
      }
    }
    const effective = this.latestParams(el, { def, params, inputs }) ?? {}
    checkModelInputs({
      host: this.host,
      ownerId,
      el,
      doc,
      canvasId,
      def,
      spec,
      effective,
      inputs,
      notices,
      blocked,
    })
    const orderedInputs = Object.fromEntries([
      ...def.inputs.filter((port) => inputs[port.id]).map((port) => [port.id, inputs[port.id]!]),
      ...Object.entries(inputs).filter(([id]) => !def.inputs.some((port) => port.id === id)),
    ])
    // 实际送入模型的素材是否符合模型声明的格式要求：这里挡住，用户不用等到上游报错
    const mediaIssues = await mediaRequirementIssues({
      host: this.host,
      ownerId,
      doc,
      capability: def.capability!,
      model: spec ?? undefined,
      params: effective,
      inputs: orderedInputs,
      details,
      signal,
    })
    for (const message of mediaIssues) blocked.push({ code: 'prepare_failed', message })
    if (referenceMode) {
      // 素材说明段放在最终提示词最前面：预览、缓存键与执行器看到的是同一份文本。
      // 非空检查已在上面按用户自己写的正文做完，这里不会让空提示词蒙混过关。
      const model = parseModelRef(String(params.model ?? ''))
      const family = briefFamily(def.capability, model?.provider, model?.model)
      if (family) {
        const imagePort = def.capability === 'image.generate' ? 'references' : 'images'
        const brief = buildReferenceBrief({
          family,
          materials: briefMaterials({
            doc,
            media: [
              ...(inputs[imagePort] ?? []).filter((item) => item.type === 'image'),
              ...Object.values(inputs)
                .flat()
                .filter((item) => item.type === 'video' || item.type === 'audio'),
            ],
            details,
            style: referenceLabelStyle(def.capability, model?.provider, model?.model),
            uses: params.referenceUses,
            connectedSources,
            presetImages: presetImages?.sent,
          }),
          userText: String(params.prompt ?? ''),
          ...(def.capability === 'video.generate' && briefTask(effective)
            ? { task: briefTask(effective)! }
            : {}),
        })
        if (brief)
          params.prompt = [brief, String(params.prompt ?? '').trim()].filter(Boolean).join('\n\n')
        const finalPrompt = [
          String(params.prompt ?? ''),
          ...(inputs.prompt ?? []).flatMap((v) => (v.type === 'text' ? [v.text] : [])),
        ].join('\n\n')
        const hint = promptLengthHint(family, finalPrompt, {
          declaredLimit: spec?.limits?.promptMaxLength,
        })
        if (hint) notices.push({ code: 'prompt_length_hint', message: hint })
      }
    }
    const references = referencePreview({
      doc,
      el,
      def,
      params,
      inputs: orderedInputs,
      collected,
      details,
      referenceLimit: limits?.references?.max,
      referenceMediaLimits: limits?.referenceMedia ?? { video: 0, audio: 0 },
      staleUnsent: staleUnsents,
    })
    if (presetImages) {
      for (const item of references.sent ?? []) {
        const image = presetImages.sent.get(item.assetId)
        if (image) {
          item.origins = ['preset']
          item.name = image.name
        }
      }
      references.unsent?.push(...presetImages.unsent)
    }
    return {
      def,
      params,
      inputs: orderedInputs,
      mentions: { details, notices, blocked },
      origins,
      references,
    }
  }

  cacheFor(el: CanvasElement, prepared: Prepared) {
    const params = this.latestParams(el, prepared) ?? {}
    const model = this.resolveModel(params.model)
    return runCache({
      type: el.nodeType,
      version: prepared.def?.version ?? el.nodeVersion,
      executor: prepared.def ? this.host.registry.executorIdentity(prepared.def) : undefined,
      params,
      inputs: prepared.inputs,
      video: prepared.def?.capability === 'video.generate' || el.nodeType === 'plein/video',
      model: model ? { ref: model.ref, version: model.version, plugin: model.plugin } : null,
      renderer: () => this.host.compositionRendererIdentity(),
    })
  }

  keyMatches(el: CanvasElement, prepared: Prepared, job: Pick<JobRow, 'cache_key' | 'cache_omit'>) {
    if (!job.cache_key) return false
    const omit = job.cache_omit ? (JSON.parse(job.cache_omit) as string[]) : []
    return this.cacheFor(el, prepared).matches(job.cache_key, omit)
  }

  private latestParams(el: CanvasElement, p: Prepared) {
    if (!p.def) return p.params
    try {
      const params = resolveParams(p.def, p.params, el.nodeVersion ?? p.def.version)
      return p.def.capability === 'image.process' ? imageProcessParams(params) : params
    } catch {
      return p.params
    }
  }

  /**
   * 按输入端口收集上游值：节点取当前采用的结果，素材元素取资产，Markdown 取正文。
   * 上游是还没结果的纯节点（不调模型，如文本节点）时就地计算。
   * 同一端口的多个上游按文档中的稳定顺序排序，布局不改变输入。
   */
  private async collectInputs(
    doc: PleinDoc,
    nodeId: string,
    ownerId: string,
    signal: AbortSignal,
    depth: number,
    trace: InputTrace,
    /** 上游节点没有结果时当作没有值，而不是报错 */
    lenient = false,
    canvasId?: string,
  ): Promise<Record<string, PortValue[]>> {
    if (depth > MAX_DEPTH) throw new NodeRunError('invalid_input', '上游连线成环或层级过深')
    const target = doc.get(nodeId)
    const exactSequence =
      target?.nodeType === SEQUENCE_TYPE &&
      (target.nodeVersion ?? 1) >= 2 &&
      target.params?.instanceVersion === 2
    if (exactSequence)
      await new SequenceMediaChecks(this.host, ownerId, signal).verifyFixedClips(doc, nodeId)
    const edges = inputEdges(doc, nodeId).filter((edge) => executionEdgeAllowed(doc, edge))
    const inputs: Record<string, PortValue[]> = {}
    for (const edge of edges) {
      const src = doc.get(edge.from[0])
      if (!src) continue
      if (src.kind === 'node') trace.resultReads?.add(src.id)
      const values = await this.upstreamValues(
        doc,
        src,
        edge.from[1],
        ownerId,
        signal,
        depth,
        trace,
        lenient,
        canvasId,
      )
      const r = src.kind === 'node' ? currentResult(src, edge.from[1]) : undefined
      const tagged = values.map((v) => ({
        ...v,
        source: src.id,
        // 普通输入也带上实际输出口：同一节点的视频与尾帧是不同引用身份。
        sourcePort: edge.from[1],
        ...(exactSequence
          ? {
              edgeId: edge.id,
              ...(r ? { resultId: r.id, runId: r.runId } : {}),
              ...(canvasId ? { sourceCanvasId: canvasId } : {}),
              ...(isGenerationOrigin(r?.generationOrigin)
                ? { generationOrigin: { ...r.generationOrigin } }
                : {}),
            }
          : {}),
      }))
      if (r) for (const v of tagged) trace.origins.set(v, { resultId: r.id, runId: r.runId })
      const port = (inputs[edge.to[1]] ??= [])
      for (const v of tagged) port.push(v)
    }
    return inputs
  }

  private async upstreamValues(
    doc: PleinDoc,
    src: CanvasElement,
    port: string,
    ownerId: string,
    signal: AbortSignal,
    depth: number,
    trace: InputTrace,
    lenient = false,
    canvasId?: string,
  ): Promise<PortValue[]> {
    const label = src.name ?? '上游'
    switch (src.kind) {
      case 'markdown':
        return src.text?.trim() ? [{ type: 'text', text: src.text }] : []
      case 'image':
      case 'video':
      case 'audio': {
        const source = CompositionSourceRef.safeParse(src.params?.compositionSource)
        if (src.params?.compositionSource !== undefined && !source.success)
          throw new NodeRunError('invalid_input', '素材的动态合成来源不合法')
        return src.assetId
          ? [
              {
                type: src.kind,
                assetId: src.assetId,
                kind: src.kind,
                ...(source.success ? { compositionSource: source.data } : {}),
              },
            ]
          : []
      }
      case 'node': {
        const r = currentResult(src, port)
        if (r) return [toPortValue(r.value)]
        const def = src.nodeType
          ? this.host.registry.nodeForRun(src.nodeType, src.nodeVersion)?.def
          : undefined
        if (def && executionOf(def) === 'inline') {
          const out: NodeOutputs = await this.host.runNode({
            type: src.nodeType!,
            version: src.nodeVersion ?? def.version,
            params: src.params,
            inputs: await this.collectInputs(
              doc,
              src.id,
              ownerId,
              signal,
              depth + 1,
              trace,
              lenient,
              canvasId,
            ),
            ownerId,
            signal,
          })
          return out[port] ?? []
        }
        if (lenient) return []
        if (src.adopted === null && src.results?.length)
          throw new NodeRunError(
            'missing_input',
            `上游节点「${label}」有候选待采用，请先查看并采用结果`,
          )
        if (currentResult(src)) {
          const output = src.ports?.outputs.find((p) => p.id === port)?.label ?? port
          throw new NodeRunError(
            'missing_input',
            `上游节点「${label}」当前候选没有可确认的「${output}」输出，请检查所选候选`,
          )
        }
        throw new NodeRunError('missing_input', `上游节点「${label}」还没有结果，请先运行它`)
      }
      default:
        return []
    }
  }
}

/** 同一处引用写多次、或多份文本带同一问题会重复报同一条：code、elementId、message 都相同的只留一条。 */
function dedupeIssues(issues: InputIssue[]): InputIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = [issue.code, issue.elementId ?? '', issue.message].join('|')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function inputValue(v: PortValue, origin?: Origin): InputValue {
  const meta = {
    ...(v.source ? { source: v.source } : {}),
    ...(v.sourcePort ? { sourcePort: v.sourcePort } : {}),
    ...origin,
  }
  const text = (t: string) =>
    t.length > TEXT_PREVIEW
      ? { text: t.slice(0, TEXT_PREVIEW), truncated: true as const }
      : { text: t }
  if (v.type === 'text') return { type: 'text', ...text(v.text), ...meta }
  if (v.type === 'json') return { type: 'json', ...text(JSON.stringify(v.value)), ...meta }
  return { type: v.type, assetId: v.assetId, ...meta }
}
