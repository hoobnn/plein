import { personalizedPrompts, type CreativePreset } from '@plein/nodes'
import { PluginMedia } from './plugin-media'
import { resolveCallModel } from './call-model'
import { sha256, canonicalHash } from '../hash'
import { scopedSocket } from './socket'
import { randomUUID } from 'node:crypto'
import { type CredentialLost, type RemoteModelsStatus, type SubmissionAudit } from '@plein/protocol'
import {
  type ModelInfo,
  type AssetRef,
  Capability,
  CompositionSourceRef,
  type CapabilityInput,
  type ExecutorContext,
  type ModelSpec,
  modelRef,
  type NodeOutputs,
  nodeKey,
  type PluginManifest,
  type PollResult,
  portAccepts,
  type ProviderCallResult,
  type ProviderContext,
  type ProviderDefinition,
  ProviderError,
  providerConfigured,
  type ProviderOutput,
  resolveParams,
  type ServerPluginDefinition,
  type VoiceCreationResult,
  type VoiceCloneInput,
  type VoiceDesignInput,
} from '@plein/plugin-sdk'
import { Readable } from 'node:stream'
import { referenceStorageHost } from '@plein/providers'
import {
  compareRemoteModels,
  RemoteModelCache,
  remoteModelsContextKey,
  remoteModelsFingerprint,
} from './remote-models'
import { mediaToolPaths } from '../assets/media'
import { motionChromePath, motionRendererIdentity } from '../motion/identity'
import type { AssetStore } from '../assets/store'
import type { OutputSpoolRef, SpoolBinding } from '../assets/output-spool'
import { credentialFingerprint as fingerprintOf, type ProviderConfigStore } from './config-store'
import { Limiter, sleep } from './limiter'
import type { PluginRegistry } from './registry'
import { scopedFetch, scopedSecrets } from './sandbox'
import {
  ambiguous,
  type CallJournal,
  type CallRecord,
  type CallStage,
  canPoll,
  credentialLostOf,
  DEFAULT_POLL_MS,
  DEFAULT_TIMEOUT_MS,
  EXPIRED,
  fetchFailed,
  lostCredential,
  NodeRunError,
  type RecordedOutput,
  providerFetch,
  recordOutputs,
  restoreOutputs,
  type RunNodeOptions,
  type ExternalExecutionContext,
  type ExternalSyncBinding,
  SHUTDOWN,
  SkippedVideoCall,
  shutdownOnly,
  stageOf,
  staged,
  toError,
  unknownSubmit,
} from './provider-protocol'

/**
 * 插件宿主：把注册表里的声明变成可运行的能力。
 * - Provider 调用归一化：选平台、注入配置与密钥、限流、轮询异步任务、超时与取消、结果文件入库；
 * - 节点执行：参数迁移与校验、输入输出端口校验，执行器只能经过宿主访问模型和资产。
 */
export class PluginHost {
  private readonly media: PluginMedia
  private limiters = new Map<string, Limiter>()
  private remoteCache: RemoteModelCache
  /** 每个平台的拉取代次：只有最新一次请求能写缓存，旧响应到达后直接丢弃 */
  private remoteGenerations = new Map<string, number>()
  /** 正在后台拉取远端列表的平台及其在途代次；前端据此显示「拉取中」并等待完成 */
  private remotePulling = new Map<string, Set<number>>()

  /** 本地导出记录使用实际入库元数据，不访问平台。 */
  assetInfo(ownerId: string, assetId: string) {
    return this.assets.get(ownerId, assetId) ?? undefined
  }

  hasPresetImage(ownerId: string, assetId: string) {
    return this.assets.hasPresetImage(ownerId, assetId)
  }

  /** Local integrity check without materializing an entire media file in memory. */
  verifyAsset(ownerId: string, assetId: string) {
    return this.assets.verifyOriginal(ownerId, assetId)
  }

  constructor(
    readonly registry: PluginRegistry,
    readonly configs: ProviderConfigStore,
    private assets: AssetStore,
    private opts: {
      presetEdits?: (ownerId: string) => CreativePreset[]
      timeoutMs?: number
      log?: (plugin: string, message: string, data?: unknown) => void
      /** 平台请求用的 fetch；测试里可换掉 */
      fetch?: typeof fetch
      /** 配音音色创建时所用的密钥组；旧音色和平台预置音色不返回 */
      voiceCredential?: (
        ownerId: string,
        provider: string,
        voiceId: string,
      ) =>
        | {
            credentialId: string
            credentialFingerprint?: string
            credentialLabel?: string
            voiceName: string
          }
        | undefined
      /** 数据目录；远端模型列表缓存落盘到 remote-models.json */
      dataDir?: string
    } = {},
  ) {
    this.media = new PluginMedia(assets)
    this.remoteCache = new RemoteModelCache(opts.dataDir ?? '')
  }

  /** 界面、内置助手与外部工具依照同一账号获取提示词，不修改插件的原始声明。 */
  promptCatalog(ownerId?: string) {
    const edits = ownerId ? (this.opts.presetEdits?.(ownerId) ?? []) : []
    const registered = [...this.registry.prompts.values()].map((p) => ({
      ...p.def,
      plugin: p.plugin,
    }))
    return { prompts: personalizedPrompts(registered, edits), presetEdits: edits }
  }

  load(plugins: ServerPluginDefinition[], builtin: boolean) {
    for (const p of plugins) {
      const entry = this.registry.register(p, { builtin })
      if (entry.status === 'error') this.log(entry.manifest.id, `加载失败：${entry.error}`)
    }
  }

  // ── Provider ──────────────────────────────────────

  /** 远端列表的缓存上下文：密钥指纹 + 平台声明的相关设置值 */
  private remoteContext(id: string) {
    const def = this.registry.providers.get(id)?.def
    const settings = this.configs.get(id).settings
    return {
      fingerprint: remoteModelsFingerprint(this.configs.get(id).secrets),
      settings: remoteModelsContextKey(def?.remoteModelsSettings, settings),
      scope: def?.remoteModelsScope ?? [],
    }
  }

  /** 没有模型列表接口的平台不展示刷新状态。 */
  remoteModelsStatus(id: string): RemoteModelsStatus | undefined {
    const def = this.registry.providers.get(id)?.def
    if (typeof def?.listRemoteModels !== 'function') return undefined
    const { fingerprint, settings } = this.remoteContext(id)
    return this.remoteCache.status(id, fingerprint, settings)
  }

  compareModels(id: string, base: ModelInfo[]) {
    const { fingerprint, settings, scope } = this.remoteContext(id)
    const remote = this.remoteCache.models(id, fingerprint, settings)
    return compareRemoteModels(
      base,
      remote,
      scope,
      this.registry.providers.get(id)?.def.modelCatalog,
    )
  }

  /** 密钥或设置被清空后丢弃缓存，避免旧上下文的列表继续显示 */
  invalidateRemoteModels(id: string) {
    this.remoteCache.invalidate(id)
  }

  /** 该平台是否有进行中的后台拉取（任一代次）；config 视图据此带 remoteModelsPending */
  remoteModelsPending(id: string): boolean {
    return (this.remotePulling.get(id)?.size ?? 0) > 0
  }

  /**
   * 拉取平台的远端模型列表并写缓存；失败只记录错误，不影响内置目录。
   * 平台未实现时返回 undefined。并发刷新按代次保护：只有最新一次请求能写缓存，
   * 写入前再核对一次密钥与设置上下文，慢的旧响应不会覆盖新结果
   */
  async refreshRemoteModels(
    id: string,
    ownerId: string,
    signal?: AbortSignal,
  ): Promise<RemoteModelsStatus | undefined> {
    const def = this.registry.providers.get(id)?.def
    if (!def || typeof def.listRemoteModels !== 'function') return undefined
    const before = this.remoteContext(id)
    const generation = (this.remoteGenerations.get(id) ?? 0) + 1
    this.remoteGenerations.set(id, generation)
    const inFlight = this.remotePulling.get(id) ?? new Set<number>()
    inFlight.add(generation)
    this.remotePulling.set(id, inFlight)
    try {
      const ctx = this.providerContext(id, ownerId, signal ?? new AbortController().signal, {
        requireEnabled: false,
      })
      const models = await def.listRemoteModels(ctx)
      if (this.remoteGenerations.get(id) !== generation) return this.remoteModelsStatus(id)
      const after = this.remoteContext(id)
      if (after.fingerprint !== before.fingerprint || after.settings !== before.settings)
        return this.remoteModelsStatus(id)
      this.remoteCache.record(id, after.fingerprint, after.settings, models)
    } catch (err) {
      // 密钥缺失、网络失败等都不拖垮内置目录：记录原因，下次刷新再试
      if (this.remoteGenerations.get(id) !== generation) return this.remoteModelsStatus(id)
      const after = this.remoteContext(id)
      if (after.fingerprint !== before.fingerprint || after.settings !== before.settings)
        return this.remoteModelsStatus(id)
      this.remoteCache.record(id, after.fingerprint, after.settings, [], toError(err).message)
    } finally {
      // pending 按代次管理：每个请求只移除自己的代次，全部结束才算不在拉取
      const inFlight = this.remotePulling.get(id)
      inFlight?.delete(generation)
      if (inFlight && inFlight.size === 0) this.remotePulling.delete(id)
    }
    return this.remoteModelsStatus(id)
  }

  /** 已启用平台中支持某能力的模型 */
  models(
    capability: Capability,
    opts: { agent?: boolean } = {},
  ): Array<ModelSpec & { ref: string; provider: string }> {
    const out: Array<ModelSpec & { ref: string; provider: string }> = []
    for (const [id, { def }] of this.registry.providers) {
      if (!this.configs.get(id).enabled) continue
      for (const m of def.models) {
        if ((!m.agentOnly || opts.agent) && m.capabilities.includes(capability))
          out.push({ ...m, ref: modelRef(id, m.id), provider: id })
      }
    }
    return out
  }

  /** 先保留用户已选的有效模型，再按平台注册顺序读取各渠道的默认声明。 */
  defaultModel(capability: Capability): string {
    const models = this.models(capability).filter((m) => !m.deprecated)
    const saved = this.configs.defaultModel(capability)
    if (saved && models.some((m) => m.ref === saved)) return saved
    for (const id of new Set(models.map((m) => m.provider))) {
      const catalog = this.registry.providers.get(id)?.def.modelCatalog
      const preferred = catalog?.defaultFor(capability)
      const selected = models.find((m) => m.provider === id && (!catalog || m.id === preferred))
      if (!selected) continue
      this.configs.setDefaultModel(capability, selected.ref)
      return selected.ref
    }
    return ''
  }

  /** 各能力的默认模型；没有可用模型的能力不列出 */
  defaultModels(): Partial<Record<Capability, string>> {
    return Object.fromEntries(
      Capability.options.flatMap((c) => {
        const ref = this.defaultModel(c)
        return ref ? [[c, ref]] : []
      }),
    )
  }

  /** 测试连接：校验配置与密钥；没有 test 方法的平台只校验配置 */
  async testProvider(id: string, ownerId: string, signal?: AbortSignal, credentialId?: string) {
    const entry = this.registry.providers.get(id)
    if (!entry) throw new ProviderError('invalid_input', `平台 ${id} 未安装`)
    const ctx = this.providerContext(id, ownerId, signal ?? new AbortController().signal, {
      requireEnabled: false,
      credentialId,
    })
    try {
      await entry.def.test?.(ctx)
    } catch (err) {
      throw toError(err)
    }
  }

  /** 平台的声音复刻说明；没装或不支持时为空 */
  voiceClone(id: string) {
    return this.registry.providers.get(id)?.def.voiceClone
  }

  /** 在平台上复刻音色（计费）：样本从调用者的资产库读，平台必须已启用 */
  async cloneVoice(
    id: string,
    ownerId: string,
    input: VoiceCloneInput,
    signal?: AbortSignal,
    credentialId?: string,
    credentialFingerprint?: string,
    credentialLabel?: string,
  ): Promise<VoiceCreationResult> {
    const spec = this.voiceClone(id)
    if (!spec) throw new ProviderError('invalid_input', `平台 ${id} 不支持声音复刻`)
    const ctx = this.providerContext(id, ownerId, signal ?? new AbortController().signal, {
      requireEnabled: true,
      credentialId,
      credentialFingerprint,
      credentialLabel,
    })
    try {
      return await spec.clone(input, ctx)
    } catch (err) {
      throw toError(err)
    }
  }

  voiceDesign(id: string) {
    return this.registry.providers.get(id)?.def.voiceDesign
  }

  async designVoice(
    id: string,
    ownerId: string,
    input: VoiceDesignInput,
    signal?: AbortSignal,
    credentialId?: string,
    credentialFingerprint?: string,
    credentialLabel?: string,
  ): Promise<VoiceCreationResult> {
    const spec = this.voiceDesign(id)
    if (!spec) throw new ProviderError('invalid_input', `平台 ${id} 不支持音色设计`)
    const ctx = this.providerContext(id, ownerId, signal ?? new AbortController().signal, {
      requireEnabled: true,
      credentialId,
      credentialFingerprint,
      credentialLabel,
    })
    try {
      return await spec.design(input, ctx)
    } catch (err) {
      throw toError(err)
    }
  }

  /** 查复刻训练状态；平台不提供查询时返回空，沿用已记下的状态 */
  async voiceStatus(
    id: string,
    ownerId: string,
    voiceId: string,
    signal?: AbortSignal,
    credentialId?: string,
    credentialFingerprint?: string,
    credentialLabel?: string,
    voiceName?: string,
  ): Promise<VoiceCreationResult | null> {
    const spec = this.voiceClone(id)
    if (!spec?.status) return null
    const ctx = this.providerContext(id, ownerId, signal ?? new AbortController().signal, {
      requireEnabled: true,
      credentialId,
      credentialFingerprint,
      credentialLabel,
      credentialVoice: voiceName,
      voiceName,
    })
    try {
      return await spec.status(voiceId, ctx)
    } catch (err) {
      throw toError(err)
    }
  }

  /** 调用模型能力；文件类结果下载后存入调用者的资产库 */
  async call<C extends Capability>(
    capability: C,
    ref: string,
    input: CapabilityInput<C>,
    opts: {
      ownerId: string
      usage?: 'agent'
      signal?: AbortSignal
      onProgress?: (p: number) => void
      onStage?: (stage: CallStage) => void
      /** 对话流式输出的文本增量 */
      onDelta?: (text: string) => void
      /** 调用记录与这次调用的键，见 CallJournal */
      journal?: { store: CallJournal; key: string }
      uploads?: Map<string, Map<string, Promise<string>>>
      execution?: ExternalExecutionContext
      onExternalSync?: (binding: ExternalSyncBinding) => void
    },
  ): Promise<ProviderCallResult> {
    const journal = opts.journal
    const recorded = journal?.store.get(journal.key)
    const replay = journal?.store.replay
    if (
      !recorded &&
      capability === 'video.generate' &&
      journal?.store.canSubmitVideo &&
      !journal.store.canSubmitVideo(journal.key)
    )
      throw new SkippedVideoCall()
    if (journal && replay) {
      const selected = journal.key === replay.key
      if (!selected && replay.video) throw new SkippedVideoCall()
      // 插件可能已经重载，或上次某一条提交明确失败而没有留下记录。
      // 允许多步执行器读取已入库的依赖，不能把无法匹配的调用当作一次新的生成。
      if (
        (!selected && recorded?.state !== 'done') ||
        (!recorded && replay.action !== 'resubmit') ||
        recorded?.dismissed
      )
        throw new ProviderError('invalid_input', '无法匹配原调用，请核对平台任务；没有重新提交')
    }
    if (recorded?.state === 'done') {
      // 内部记录仅存资产引用；恢复时还原公开 outputs.data，不能改变插件读取字节的合同。
      try {
        return await this.assets.activity.run(async () => {
          // 按内容逐个读取并校验，避免多个大文件并发读取，以及随后再次校验同一文件。
          const bytes = new Map<string, Uint8Array>()
          const outputs: ProviderOutput[] = []
          for (const [index, output] of recorded.result.outputs.entries()) {
            const asset = recorded.dataAssets?.[index]
            if (!asset) {
              outputs.push(output)
              continue
            }
            if (output.type !== 'file') throw new Error('已完成输出的字节引用与文件不匹配')
            const prior = bytes.get(asset.assetId)
            // 同一素材出现在多个可变输出里时，各自仍有独立的字节视图。
            const data = prior
              ? prior.slice()
              : await this.assets.readOriginal(opts.ownerId, asset.assetId)
            if (!prior) bytes.set(asset.assetId, data)
            outputs.push({ ...output, data })
          }
          for (const id of new Set(recorded.result.assets.map((asset) => asset.assetId)))
            if (!bytes.has(id)) await this.assets.verifyOriginal(opts.ownerId, id)
          return { ...recorded.result, outputs }
        })
      } catch (error) {
        throw fetchFailed(
          new ProviderError('unavailable', `已入库输出无法读取：${(error as Error).message}`, {
            retryable: false,
          }),
          recorded.remoteId,
          false,
        )
      }
    }
    let trace = recorded?.trace
    let provider = recorded?.provider
    let credentialId = recorded?.credentialId
    let credentialFingerprint = recorded?.credentialFingerprint
    let credentialLabel = recorded?.credentialLabel
    let credentialSource = recorded?.credentialSource
    let credentialVoice = recorded?.credentialVoice
    const record = (r: CallRecord, kind?: SubmissionAudit['kind']) => {
      journal?.store.set(
        journal.key,
        {
          ...r,
          model: ref,
          capability,
          ...(trace ? { trace } : {}),
          ...(provider ? { provider } : {}),
          ...(credentialId ? { credentialId } : {}),
          ...(credentialFingerprint ? { credentialFingerprint } : {}),
          ...(credentialLabel ? { credentialLabel } : {}),
          ...(credentialSource ? { credentialSource } : {}),
          ...(credentialVoice ? { credentialVoice } : {}),
        },
        kind
          ? {
              id: randomUUID(),
              at: Date.now(),
              callKey: journal.key,
              kind,
              ...trace,
            }
          : undefined,
      )
    }

    const { parsed, entry, model } = resolveCallModel(this.registry, capability, ref, opts.usage)
    provider ??= parsed.provider

    // 节点上残留的取值（表单已隐藏）不该让整次生成失败。
    const unsupported = (['seed', 'duration', 'speed', 'instruction', 'audio'] as const).filter(
      (k) => model.limits?.[k] === false,
    )
    if (unsupported.some((k) => k in input)) {
      const rest = { ...input } as Record<string, unknown>
      for (const k of unsupported) delete rest[k]
      input = rest as unknown as typeof input
    }

    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const lifetime = this.registry.providerLifetime(entry.plugin)
    const signal = AbortSignal.any([
      ...(lifetime ? [lifetime] : []),
      timeout,
      ...(opts.signal ? [opts.signal] : []),
    ])
    // 已经取到的输出仍按本次调用的清单入库，重载后不得读取新插件的权限。
    const manifest = this.manifest(entry.plugin)
    // 同一个任务里的同一次调用，幂等键不变（重启、重新提交都一样）
    const idempotencyKey = journal?.store.id
      ? `plein-${sha256(`${journal.store.id}\n${journal.key}`).slice(0, 32)}`
      : undefined
    const voiceId =
      capability === 'audio.speech' ? (input as CapabilityInput<'audio.speech'>).voice : undefined
    const voiceCredential =
      !credentialId && voiceId
        ? this.opts.voiceCredential?.(opts.ownerId, parsed.provider, voiceId)
        : undefined
    if (voiceCredential) {
      credentialId = voiceCredential.credentialId
      credentialFingerprint = voiceCredential.credentialFingerprint
      credentialSource = 'voice'
      credentialVoice = voiceCredential.voiceName
    }
    const providerConfig = this.configs.get(parsed.provider)
    credentialId ??= providerConfig.activeCredential
    const credential = providerConfig.credentials.find((item) => item.id === credentialId)
    credentialLabel ??= credential?.label ?? voiceCredential?.credentialLabel
    credentialFingerprint ??= credential ? fingerprintOf(credential.secrets) : undefined
    if (voiceCredential && !credential)
      throw lostCredential(
        new ProviderError(
          'auth',
          `音色「${voiceCredential.voiceName}」所属的 Key「${voiceCredential.credentialLabel ?? credentialId!.slice(0, 8)}」已删除，请在节点上改用其他音色，或重新复刻后再运行。`,
          { retryable: false },
        ),
        { reason: 'missing', voice: voiceCredential.voiceName },
      )
    if (
      voiceCredential &&
      credentialFingerprint &&
      fingerprintOf(credential!.secrets) !== credentialFingerprint
    )
      throw lostCredential(
        new ProviderError(
          'auth',
          `音色「${voiceCredential.voiceName}」所属的 Key「${credential?.label ?? voiceCredential.credentialLabel ?? credentialId!.slice(0, 8)}」已被替换，请在节点上改用其他音色，或重新复刻后再运行。`,
          { retryable: false },
        ),
        { reason: 'replaced', voice: voiceCredential.voiceName },
      )
    const { onDelta } = opts
    let ctx: ProviderContext | undefined
    const providerCtx = () => {
      if (!ctx) {
        ctx = this.providerContext(parsed.provider, opts.ownerId, signal, {
          requireEnabled: true,
          idempotencyKey,
          credentialId,
          credentialFingerprint,
          credentialLabel,
          credentialVoice,
          execution: opts.execution,
          onExternalSync: opts.onExternalSync,
        })
        if (opts.uploads && capability === 'video.generate') {
          const key = canonicalHash({
            provider,
            credentialId,
            credentialFingerprint,
            settings: ctx.settings,
          })
          const uploads = opts.uploads.get(key) ?? new Map<string, Promise<string>>()
          opts.uploads.set(key, uploads)
          ctx.referenceUploads = uploads
        }
        if (onDelta) ctx.stream = (d) => onDelta(d.text)
      }
      return ctx
    }
    const { def } = entry
    const pollable = canPoll(def, model, capability)
    const limiter = this.limiter(parsed.provider, def.limits)
    const modelTitle = model.title
    const via =
      providerConfig.credentials.length >= 2 && credential
        ? `${def.title}（${credential.label}）· ${modelTitle}`
        : `${def.title} · ${modelTitle}`
    const stage = (phase: CallStage['phase']) => opts.onStage?.({ phase, via })
    // 远端已受理、且没有明确失败：此后的错误（轮询或下载结果时网络抖动、超时、用户取消）
    // 保留调用记录，重试、重启或重新获取时接着轮询，不能重新提交付费任务
    let remoteFailed = false
    let remote: string | undefined
    const spools = new Map<number, OutputSpoolRef>()
    const binding = (outputIndex: number): SpoolBinding => ({
      ownerId: opts.ownerId,
      jobId: journal?.store.id ?? '',
      callKey: journal?.key ?? '',
      ...(trace?.attemptId ? { attemptId: trace.attemptId } : {}),
      outputIndex,
    })
    const saveFetched = async (outputs: ProviderOutput[], usage?: ProviderCallResult['usage']) => {
      if (!journal) return
      let saved: RecordedOutput[] | undefined
      const publish = () =>
        record({
          state: 'fetched',
          // 构造暂存引用前就失败时，仍尽力留下原来的内联或 dropped 记录。
          outputs: saved ?? recordOutputs(outputs),
          ...(usage ? { usage } : {}),
          ...(remote ? { remoteId: remote } : {}),
        })
      try {
        await this.assets.activity.run(async () => {
          spools.clear()
          saved = recordOutputs(
            outputs,
            journal.store.id
              ? (data, index) => {
                  const spool = this.assets.outputSpool.describe(data, binding(index))
                  spools.set(index, spool)
                  return spool
                }
              : undefined,
          )
          // 在首次磁盘写入前保存调用绑定，闭合 rename 完成而 journal 尚未更新的退出窗口。
          publish()
          for (const [index, spool] of spools) {
            const output = outputs[index]!
            if (output.type !== 'file' || !output.data) throw new Error('暂存输出缺少字节')
            const ready = await this.assets.outputSpool.write(spool, output.data, binding(index))
            saved[index] = {
              ...(saved[index] as Extract<RecordedOutput, { type: 'file' }>),
              spool: ready,
            }
            spools.set(index, ready)
          }
          publish()
        })
      } catch (error) {
        // 预登记或磁盘失败不意味着未提交；尽力保留 fetched/dropped 事实，绝不退回 submit。
        if (journal.store.get(journal.key)?.state !== 'fetched') publish()
        throw fetchFailed(
          new ProviderError('unavailable', `平台输出暂存失败：${(error as Error).message}`, {
            retryable: false,
          }),
          remote,
          !!remote && pollable,
        )
      }
    }
    let fetched: { outputs: ProviderOutput[]; usage?: ProviderCallResult['usage'] } | undefined
    if (recorded?.state === 'fetched') {
      remote = recorded.remoteId
      const outputs = restoreOutputs(recorded.outputs)
      if (outputs) {
        fetched = { outputs, usage: recorded.usage }
        for (const [index, output] of recorded.outputs.entries())
          if (output.type === 'file' && output.spool) spools.set(index, output.spool)
      }
    }

    /** 轮询远端任务直到结束 */
    const pollUntilDone = async (remoteId: string, first: number) => {
      if (!pollable || !def.poll)
        throw new ProviderError('unavailable', '平台已受理，但当前不支持重新查询；没有重新提交', {
          retryable: false,
        })
      let wait = first
      try {
        for (;;) {
          await sleep(wait, signal)
          const r: PollResult = await def.poll(remoteId, providerCtx())
          if (r.state === 'succeeded') return r
          if (r.state === 'failed') {
            remoteFailed = true
            const err = new ProviderError(r.error.code, r.error.message, {
              // 已受理的视频终态不能走「再次提交」重试。保留平台原错误，用户仍可主动发起新作业。
              retryable: journal?.store.canSubmitVideo ? false : r.error.retryable,
            })
            throw staged(err, r.error.code === 'cancelled' ? 'remote_canceled' : 'remote_failed')
          }
          // 短剧画布可能在首次受理后才补齐远端节点号。先持久化，再用完整回执续查和取消。
          if (
            parsed.provider === 'plein/jimeng-novel' &&
            'remoteId' in r &&
            typeof r.remoteId === 'string' &&
            r.remoteId &&
            r.remoteId !== remoteId
          ) {
            record({ state: 'pending', remoteId: r.remoteId })
            remoteId = r.remoteId
            remote = remoteId
          }
          // 平台未报告排队或生成时，只能确认已受理，不能推测实际进度。
          stage(
            r.remote === 'queued' ? 'queued' : r.remote === 'running' ? 'generating' : 'accepted',
          )
          if (r.progress !== undefined) opts.onProgress?.(r.progress)
          wait = r.pollAfterMs ?? DEFAULT_POLL_MS
        }
      } catch (err) {
        // 用户取消或超时：通知平台取消远端任务（尽力而为）；平台不一定停得下来，调用记录留着
        if (
          signal.aborted &&
          !lifetime?.aborted &&
          !remoteFailed &&
          opts.signal?.reason !== SHUTDOWN
        ) {
          if (opts.signal?.aborted) record({ state: 'pending', remoteId, canceled: true })
          if (def.cancel) {
            // 生成的 signal 已中止；取消请求必须使用独立、有限时长的上下文。
            const cancelCtx = this.providerContext(
              parsed.provider,
              opts.ownerId,
              AbortSignal.timeout(10_000),
              {
                requireEnabled: false,
                credentialId,
                credentialFingerprint,
                credentialLabel,
                credentialVoice,
              },
            )
            await def.cancel(remoteId, cancelCtx).catch(() => {})
          }
        }
        throw err
      }
    }

    try {
      if (!fetched) {
        if (limiter.full) stage('waiting')
        fetched = await limiter.run(async () => {
          // 受理记录不能退回提交：平台升级移除了查询合同，或同步大文件没有可恢复字节时，
          // 保留原调用记录供人工处理，不能用新生成冒充“重新获取”。
          if (recorded?.state === 'fetched' && !(recorded.remoteId && pollable))
            throw fetchFailed(
              new ProviderError(
                'unavailable',
                '结果没有可恢复的本地字节，平台不支持重新查询；没有重新提交',
                {
                  retryable: false,
                },
              ),
              recorded.remoteId,
              false,
            )
          if (recorded?.state === 'pending') {
            // 之前已经提交过（重启、重试或重新获取）：接着轮询，不再提交
            remote = recorded.remoteId
            stage('accepted')
            return pollUntilDone(recorded.remoteId, 0)
          }
          if (recorded?.state === 'fetched' && recorded.remoteId && pollable) {
            // 记录里的结果没存字节：再查一次平台拿结果
            remote = recorded.remoteId
            stage('accepted')
            return pollUntilDone(recorded.remoteId, 0)
          }
          if (recorded?.state === 'submitting' || recorded?.state === 'unknown') {
            // 上次提交没收到回应：有查询合同就先查，查不到或没有查询合同时，只有幂等才用同一个键重新提交
            const found = await this.verifySubmit(def, providerCtx(), idempotencyKey, recorded)
            if (found) {
              remote = found.remoteId
              record({ state: 'pending', remoteId: found.remoteId })
              stage('accepted')
              return pollUntilDone(found.remoteId, 0)
            }
            if (replay && replay.action !== 'resubmit')
              throw unknownSubmit(def.title, '暂时查不到原任务，没有重新提交')
          }
          let submitted: Awaited<ReturnType<typeof def.submit>>
          let verified = false
          const context = providerCtx()
          for (;;) {
            stage('submitting')
            signal.throwIfAborted()
            trace = { attemptId: randomUUID(), requestId: randomUUID() }
            // 同步落盘失败时不会进入 submit，更不会发请求。
            record({ state: 'submitting', at: Date.now() }, 'submit_started')
            context.submission = {
              requestId: trace.requestId,
              response: ({ logId, httpStatus }) => {
                const safeLog = logId?.replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 160)
                trace = { ...trace!, httpStatus, ...(safeLog ? { logId: safeLog } : {}) }
                const current = journal?.store.get(journal.key)
                if (current) record(current, 'response')
              },
            }
            try {
              if (parsed.provider === 'plein/jimeng-canvas')
                Object.assign(context, {
                  isSubmissionReplay:
                    verified || recorded?.state === 'submitting' || recorded?.state === 'unknown',
                })
              submitted = await def.submit(
                {
                  capability,
                  model: parsed.model,
                  input,
                  ...(opts.usage ? { usage: opts.usage } : {}),
                },
                context,
              )
              break
            } catch (err) {
              // 服务退出：留着 submitting，重启后按状态未知核查
              if (opts.signal?.reason === SHUTDOWN) throw err
              // 没有调用记录（智能体、插件能力直接调用）时无从恢复，原样抛出
              if (!journal || !ambiguous(err)) {
                journal?.store.delete(journal.key, err instanceof ProviderError && err.retryable)
                throw err
              }
              const message = (err as Error)?.message ?? String(err)
              const unknown = { state: 'unknown' as const, at: Date.now(), message }
              record(unknown, 'submit_unknown')
              if (opts.signal?.aborted) throw err
              // 平台有查询或幂等合同：马上核查一次；查到就接着轮询，幂等时用同一个键再提交一次
              if (verified || !(def.lookup || def.idempotent))
                throw unknownSubmit(def.title, message, err)
              verified = true
              const found = await this.verifySubmit(def, providerCtx(), idempotencyKey, unknown)
              if (found) {
                remote = found.remoteId
                record({ state: 'pending', remoteId: found.remoteId })
                stage('accepted')
                return pollUntilDone(found.remoteId, 0)
              }
            }
          }
          if (submitted.state === 'succeeded') return submitted
          remote = submitted.remoteId
          // 平台受理是持久事实；即使插件缺少查询实现，也先保存已知远端 ID。
          record({ state: 'pending', remoteId: submitted.remoteId })
          stage('accepted')
          if (!pollable)
            throw new ProviderError(
              'unavailable',
              `平台 ${def.title} 已受理，但当前不支持重新查询；没有重新提交`,
              { retryable: false },
            )
          return pollUntilDone(submitted.remoteId, submitted.pollAfterMs ?? DEFAULT_POLL_MS)
        }, signal)
        await saveFetched(fetched.outputs, fetched.usage)
      }
    } catch (err) {
      const error =
        timeout.aborted && !opts.signal?.aborted
          ? new ProviderError('timeout', '任务超时')
          : toError(err)
      const failedAt = stageOf(err)
      if (failedAt) staged(error, failedAt)
      // 平台明确失败：删掉记录，重跑时重新提交；其余情况（受理后出错、提交状态未知）记录留着
      if (remoteFailed) journal?.store.delete(journal.key)
      throw error
    }

    // 下载、保存结果：用户取消了也照样存（已经生成、可能已计费），只有服务退出时中止
    const storeSignal = AbortSignal.any([
      AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      shutdownOnly(opts.signal),
    ])
    return this.assets.activity
      .run(async () => {
        let outputs = fetched.outputs
        if (outputs.some((o) => o.type === 'file')) stage('saving')
        let assets: AssetRef[]
        try {
          // 只有远端 URL 的结果仍需下载；本地字节或 spool 完整的恢复不校验 Key。
          if (
            outputs.some(
              (output, index) =>
                output.type === 'file' && !!output.url && !output.data && !spools.has(index),
            )
          )
            providerCtx()
          assets = await this.storeOutputs(
            manifest,
            outputs,
            opts.ownerId,
            storeSignal,
            spools,
            binding,
          )
        } catch (err) {
          // 结果地址过期：平台能再查就拿一份新地址再存一次
          const status = (err as { status?: number }).status
          if (
            status &&
            EXPIRED.has(status) &&
            remote &&
            pollable &&
            def.poll &&
            !storeSignal.aborted
          ) {
            try {
              const again = await def.poll(remote, providerCtx())
              if (again.state !== 'succeeded') throw err
              outputs = again.outputs
              await saveFetched(outputs, fetched.usage)
              assets = await this.storeOutputs(
                manifest,
                outputs,
                opts.ownerId,
                storeSignal,
                spools,
                binding,
              )
            } catch (again) {
              throw fetchFailed(again, remote, true)
            }
          } else throw fetchFailed(err, remote, !!remote && pollable)
        }
        const dataAssets: Record<number, AssetRef> = {}
        let fileIndex = 0
        const publicOutputs: ProviderOutput[] = []
        const storedOutputs: ProviderOutput[] = []
        for (const [index, output] of outputs.entries()) {
          if (output.type !== 'file') {
            publicOutputs.push(output)
            storedOutputs.push(output)
            continue
          }
          const asset = assets[fileIndex++]!
          if (output.data || spools.has(index)) {
            dataAssets[index] = asset
            const { data: _data, ...metadata } = output
            storedOutputs.push(metadata)
            publicOutputs.push({
              ...metadata,
              data: output.data ?? (await this.assets.readOriginal(opts.ownerId, asset.assetId)),
            })
          } else {
            publicOutputs.push(output)
            storedOutputs.push(output)
          }
        }
        const result: ProviderCallResult = { outputs: publicOutputs, assets, usage: fetched.usage }
        record({
          state: 'done',
          result: { ...result, outputs: storedOutputs },
          ...(Object.keys(dataAssets).length ? { dataAssets } : {}),
          ...(remote ? { remoteId: remote } : {}),
        })
        // done 已经持久化才删除恢复副本；删除失败保留孤儿，后续按引用和宽限期清理。
        for (const [index, spool] of spools)
          await this.assets.outputSpool
            .remove(spool, binding(index))
            .catch((error) =>
              this.log(entry.plugin, '平台输出暂存清理失败', { message: (error as Error).message }),
            )
        return result
      })
      .catch((error) => {
        if (stageOf(error)) throw error
        // 包含 ingest 后的结果登记/公开字节恢复失败；已受理事实不能退回无恢复状态。
        throw fetchFailed(error, remote, !!remote && pollable)
      })
  }

  /**
   * 提交状态未知时核查：平台实现了 lookup 就按幂等键查，找到返回远端任务。
   * 返回 null 表示可以用同一个键接着提交，只在平台声明了幂等提交时才会这样：
   * 查不到不等于没受理（平台的查询可能有延迟），不幂等时重新提交可能重复计费，
   * 所以仍按「状态未知」交给用户稍后重新核查或确认后重新提交
   */
  private async verifySubmit(
    def: ProviderDefinition,
    ctx: ProviderContext,
    key: string | undefined,
    recorded: Extract<CallRecord, { state: 'submitting' | 'unknown' }>,
  ): Promise<{ remoteId: string } | null> {
    const message = recorded.state === 'unknown' ? recorded.message : '上次提交时服务退出'
    if (key && def.lookup) {
      let found: { remoteId: string } | null
      try {
        found = await def.lookup(key, ctx)
      } catch (err) {
        throw unknownSubmit(def.title, `${message}；核查失败：${(err as Error).message}`, err)
      }
      if (found || def.idempotent) return found
      throw unknownSubmit(
        def.title,
        `${message}；平台暂时查不到这个任务，可能还没同步，请稍后重新核查`,
      )
    }
    if (key && def.idempotent) return null
    throw unknownSubmit(def.title, message)
  }

  /** 内置方舟平台按设置额外放行用户自备的 S3 兼容存储主机，只放行上传会用到的那一个 */
  private storageHosts(id: string, plugin: string, settings: Record<string, unknown>) {
    if (!['volc/ark', 'volc/ark-plan'].includes(id) || !this.registry.plugin(plugin)?.builtin)
      return []
    const host = referenceStorageHost(settings)
    return host ? [host] : []
  }

  /** 方舟只接受公网地址的参考视频：没有配置中转存储时，提交前就说明 */
  referenceVideoProblem(provider: string) {
    if (!['volc/ark', 'volc/ark-plan'].includes(provider)) return null
    const { settings, secrets } = this.configs.get(provider)
    const own = this.configs.credential(provider)?.secrets ?? secrets
    return settings.referenceBucket && own.ARK_TOS_ACCESS_KEY && own.ARK_TOS_SECRET_KEY
      ? null
      : '使用参考视频需要先配置「视频参考存储」（设置 → 模型平台 → 火山方舟）；图片和音频参考不需要'
  }

  private providerContext(
    id: string,
    ownerId: string,
    signal: AbortSignal,
    opts: {
      requireEnabled: boolean
      idempotencyKey?: string
      credentialId?: string
      credentialFingerprint?: string
      credentialLabel?: string
      credentialVoice?: string
      voiceName?: string
      execution?: ExternalExecutionContext
      onExternalSync?: (binding: ExternalSyncBinding) => void
    },
  ): ProviderContext {
    const entry = this.registry.providers.get(id)
    if (!entry) throw new ProviderError('unavailable', `平台 ${id} 已停用`, { retryable: false })
    const { def, plugin } = entry
    const manifest = this.manifest(plugin)
    const config = this.configs.get(id)
    const credential = this.configs.credential(id, opts.credentialId)
    const label =
      opts.credentialLabel ?? credential?.label ?? opts.credentialId?.slice(0, 8) ?? '默认'
    const credentialError = (reason: CredentialLost['reason']) => {
      const missing = reason === 'missing'
      const message = opts.voiceName
        ? `音色「${opts.voiceName}」所属的 Key「${label}」${missing ? '已删除' : '已被替换'}，无法查询训练状态。请恢复原 Key，或重新复刻`
        : opts.credentialVoice
          ? `音色「${opts.credentialVoice}」所属的 Key「${label}」${missing ? '已删除' : '已被替换'}，请在节点上改用其他音色，或重新复刻后再运行。`
          : missing
            ? `原来的 Key「${label}」已删除，无法取回之前的结果。为避免重复计费没有自动重新提交。`
            : `原来的 Key「${label}」已被替换，暂时无法取回结果。把这组 Key 改回原来的内容后可重新获取；不需要原结果的话，可以用当前 Key 重新提交（会再次计费）。`
      return lostCredential(new ProviderError('auth', message, { retryable: false }), {
        reason,
        ...(opts.credentialVoice ? { voice: opts.credentialVoice } : {}),
      })
    }
    if (opts.credentialId && !credential) throw credentialError('missing')
    const secrets = credential?.secrets ?? config.secrets
    if (opts.credentialFingerprint && fingerprintOf(secrets) !== opts.credentialFingerprint)
      throw credentialError('replaced')
    if (opts.requireEnabled && !config.enabled)
      throw new ProviderError('unavailable', `平台 ${def.title} 未启用`)
    const settings = def.settings.safeParse(config.settings)
    if (!settings.success)
      throw new ProviderError(
        'invalid_input',
        `平台 ${def.title} 的设置不正确：${settings.error.message}`,
      )
    for (const s of def.secrets) {
      if (s.required && !secrets[s.name])
        throw new ProviderError('auth', `平台 ${def.title} 缺少 ${s.title}`)
    }
    if (!providerConfigured(def, secrets))
      throw new ProviderError('auth', `平台 ${def.title} 缺少一组完整的鉴权密钥`)
    const fetchScoped = scopedFetch(
      manifest,
      this.opts.fetch ?? providerFetch,
      this.storageHosts(id, plugin, settings.data),
    )
    return {
      settings: settings.data,
      socket: (url, headers) => scopedSocket(manifest, url, headers, signal),
      secret: scopedSecrets(manifest, secrets),
      fetch: ((input: string | URL | Request, init?: RequestInit) =>
        fetchScoped(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        })) as typeof fetch,
      signal,
      log: (message, data) => this.log(plugin, message, data),
      files: { read: (ref) => this.media.readAsset(manifest, ownerId, ref) },
      ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      ...(opts.execution ? { execution: opts.execution } : {}),
      ...(opts.onExternalSync ? { onExternalSync: opts.onExternalSync } : {}),
    }
  }

  private async storeOutputs(
    manifest: PluginManifest,
    outputs: ProviderOutput[],
    ownerId: string,
    signal: AbortSignal,
    spools = new Map<number, OutputSpoolRef>(),
    binding?: (index: number) => SpoolBinding,
  ) {
    const refs: AssetRef[] = []
    for (const [index, out] of outputs.entries()) {
      if (out.type !== 'file') continue
      let body: Readable
      const spool = spools.get(index)
      if (spool && binding) body = await this.assets.outputSpool.read(spool, binding(index))
      else if (out.data) body = Readable.from([Buffer.from(out.data)])
      else if (out.url) {
        // 结果文件同样只能从声明过的域名下载
        const res = await scopedFetch(manifest)(out.url, { signal })
        if (!res.ok || !res.body)
          throw Object.assign(
            new ProviderError('unavailable', `下载结果失败：HTTP ${res.status}`, {
              retryable: !EXPIRED.has(res.status),
            }),
            { status: res.status },
          )
        body = Readable.fromWeb(res.body as never)
      } else throw new ProviderError('unknown', '平台返回的文件既没有 url 也没有 data')
      try {
        const asset = await this.assets.ingest(ownerId, body, {
          mime: out.mime,
          name: out.name ?? `${out.kind}`,
        })
        // 字幕保留原名、格式和在输出列表中的位置，在资产协议中作为普通文件。
        refs.push({
          assetId: asset.id,
          kind: out.kind === 'subtitle' ? 'file' : out.kind,
          mime: asset.mime,
        })
      } finally {
        body.destroy()
      }
    }
    return refs
  }

  private limiter(id: string, limits?: { concurrency?: number; requestsPerMinute?: number }) {
    let l = this.limiters.get(id)
    if (!l) {
      l = new Limiter(limits?.concurrency, limits?.requestsPerMinute)
      this.limiters.set(id, l)
    } else l.configure(limits?.concurrency, limits?.requestsPerMinute)
    return l
  }

  // ── 节点执行 ──────────────────────────────────────

  async runNode(opts: RunNodeOptions): Promise<NodeOutputs> {
    const node = this.registry.nodeForRun(opts.type, opts.version)
    if (!node)
      throw new NodeRunError(
        'not_installed',
        `节点 ${nodeKey(opts.type, opts.version)} 未安装，且没有可迁移的执行器`,
      )
    const key = nodeKey(node.def.type, node.def.version)
    const executor = this.registry.executors.get(key)
    if (!executor) throw new NodeRunError('not_executable', `节点 ${node.def.title} 没有执行器`)
    let params: Record<string, unknown>
    try {
      params = resolveParams(node.def, opts.params, opts.version)
    } catch (err) {
      throw new NodeRunError('invalid_params', `参数不正确：${(err as Error).message}`)
    }
    const inputs = opts.inputs ?? {}
    for (const port of node.def.inputs) {
      const values = inputs[port.id] ?? []
      if (port.required && values.length === 0)
        throw new NodeRunError('missing_input', `缺少输入：${port.label}`)
      if (!port.multiple && values.length > 1)
        throw new NodeRunError('invalid_input', `输入 ${port.label} 只能连一个`)
      for (const v of values) {
        if (!portAccepts(port.type, v.type))
          throw new NodeRunError('invalid_input', `输入 ${port.label} 不接受 ${v.type}`)
      }
    }

    const manifest = this.manifest(executor.plugin)
    const signal = opts.signal ?? new AbortController().signal
    // 同样的调用可能有意发多次（例如一次要多张候选图），按出现次序区分
    const seen = new Map<string, number>()
    const callKey = (capability: string, model: string, input: unknown) => {
      const hash = canonicalHash({ capability, model, input })
      const n = seen.get(hash) ?? 0
      seen.set(hash, n + 1)
      const replay = opts.journal?.replay
      if (replay?.single && replay.action !== 'resubmit' && seen.size === 1 && n === 0) {
        // 单次异步生成的续查只用已有 ID，不会送出新输入。执行器升级导致请求哈希变化时，
        // 仍须确认是原模型、原能力；多条或缺身份依据的旧记录一律要求键精确匹配。
        const original = opts.journal?.get(replay.key)
        if (
          original?.model === model &&
          original.capability === capability &&
          (original.state === 'pending' || original.state === 'fetched') &&
          original.remoteId
        )
          return replay.key
      }
      return `${hash}#${n}`
    }
    const ctx: ExecutorContext = {
      params,
      inputs,
      signal,
      progress: (f, m) => opts.onProgress?.(Math.min(1, Math.max(0, f)), m),
      log: (message, data) => this.log(executor.plugin, message, data),
      ...this.services(manifest, {
        ownerId: opts.ownerId,
        signal,
        onProgress: (p) => opts.onProgress?.(p),
        onStage: opts.onStage,
        journal: opts.journal && {
          store: opts.journal,
          key: (capability, model, input) => callKey(capability, model, input),
        },
        execution: opts.execution,
        onExternalSync: opts.onExternalSync,
      }),
    }

    let outputs: NodeOutputs
    try {
      outputs = await executor.def.run(ctx)
    } catch (err) {
      if (err instanceof NodeRunError) throw err
      const e = toError(err)
      const wrapped = new NodeRunError(e.code, e.message, e.retryable)
      wrapped.stage = stageOf(err)
      const credentialLost = credentialLostOf(e)
      if (credentialLost) Object.assign(wrapped, { credentialLost })
      throw wrapped
    }
    for (const [port, values] of Object.entries(outputs)) {
      const spec = node.def.outputs.find((p) => p.id === port)
      if (!spec) throw new NodeRunError('invalid_output', `执行器输出了未声明的端口 ${port}`)
      for (const v of values) {
        if (!portAccepts(spec.type, v.type))
          throw new NodeRunError('invalid_output', `输出 ${spec.label} 不应为 ${v.type}`)
        if ('assetId' in v && v.compositionSource) {
          const parsed = CompositionSourceRef.safeParse(v.compositionSource)
          if (!parsed.success) throw new NodeRunError('invalid_output', '动态合成来源不合法')
          for (const id of [
            parsed.data.bundleAssetId,
            parsed.data.manifestAssetId,
            ...parsed.data.dependencyAssetIds,
          ])
            if (!this.assets.get(opts.ownerId, id))
              throw new NodeRunError('invalid_output', '动态合成来源缺失或不可访问')
          v.compositionSource = parsed.data
        }
      }
    }
    return outputs
  }

  /**
   * 插件代码可用的宿主服务：调模型、读写资产、处理媒体，都按插件清单的权限裁剪。
   * 节点执行器和插件能力共用。
   */
  services(
    manifest: PluginManifest,
    opts: {
      ownerId: string
      signal: AbortSignal
      onProgress?: (fraction: number) => void
      onStage?: (stage: CallStage) => void
      journal?: {
        store: CallJournal
        key: (capability: string, model: string, input: unknown) => string
      }
      execution?: ExternalExecutionContext
      onExternalSync?: (binding: ExternalSyncBinding) => void
    },
  ): Pick<ExecutorContext, 'providers' | 'assets' | 'media'> {
    const { ownerId, signal } = opts
    // 每次执行单独持有，禁止跨用户、跨作业复用上传凭据或已签名地址。
    const uploads = new Map<string, Map<string, Promise<string>>>()
    return {
      providers: {
        call: (capability, model, input) =>
          this.call(capability, model, input, {
            ownerId,
            signal,
            uploads,
            onProgress: opts.onProgress,
            onStage: opts.onStage,
            journal: opts.journal && {
              store: opts.journal.store,
              key: opts.journal.key(capability, model, input),
            },
            execution: opts.execution,
            onExternalSync: opts.onExternalSync,
          }),
        models: (capability) => this.models(capability),
      },
      ...this.media.services(manifest, ownerId, signal, opts.onProgress),
    }
  }

  compositionRendererIdentity(): string {
    return motionRendererIdentity(mediaToolPaths(), motionChromePath())
  }

  /** 插件清单（插件已登记） */
  pluginManifest(id: string) {
    return this.manifest(id)
  }
  private manifest(plugin: string): PluginManifest {
    return this.registry.plugin(plugin)!.manifest
  }

  private log(plugin: string, message: string, data?: unknown) {
    if (this.opts.log) this.opts.log(plugin, message, data)
    else console.log(`[plugin ${plugin}] ${message}`, data ?? '')
  }
}
