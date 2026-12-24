import { RunInputs, type Inspection, type Prepared } from './run-inputs'
export type { Inspection } from './run-inputs'
import { canonicalHash } from '../hash'
import { isAiAnalysisType, AI_ANALYSIS_LIMITS, MOTION_TYPE, SEQUENCE_TYPE } from '@plein/nodes'
import { aiAnalysisUnit } from './ai-analysis'
import { appendDeliveryRecord, freezeDeliveryOrigins } from '../executors/delivery'
import { newId } from '../ids'
import {
  addResults,
  adoptResult,
  type CanvasElement,
  createDoc,
  currentResult,
  type NodeResult,
  type NodeRun,
  type PleinDoc,
  setParams,
  SYSTEM_ORIGIN,
  writeRun,
} from '@plein/doc'
import { FlowGraph, runDag, type StepOutcome } from '@plein/flow'
import * as Y from 'yjs'
import {
  executionOf,
  type NodeDefinition,
  nodeKey,
  parseModelRef,
  ProviderError,
  resolveParams,
} from '@plein/plugin-sdk'
import type {
  BatchItem,
  FlowRunOptions,
  GroupInfo,
  HeldReason,
  ImpactRunOptions,
  GroupRunOptions,
  GroupRunStarted,
  GroupRunState,
  GroupRunSummary,
  JobInfo,
  JobList,
  LatestNodeJobs,
  PreparedInput,
  RecoverJobOptions,
  RunActivity,
  StaleNodes,
} from '@plein/protocol'
import { sleep } from '../plugins/limiter'
import { type PluginHost } from '../plugins/host'
import {
  type CallRecord,
  type ExternalSyncBinding,
  NodeRunError,
  SHUTDOWN,
  stageOf,
} from '../plugins/provider-protocol'
import { linkStore } from '../external-canvas/store'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { fillModels, modelEntry } from './models'
import { mentionEdges } from './mentions'
import { executionEdges, runGraph, toResultValue } from './graph'

import {
  executionOrigin,
  newSubmission,
  outputCall,
  outputEvidence,
  type OutputEvidence,
  parseFrozen,
} from './frozen'
import { adoptionChanged, adoptionRevisionOf, adoptionSnapshot, parseAdoption } from './adoption'
import { decodeSyncCredential, includesSnapshot } from '../sync/snapshot'
import { SequenceMediaChecks } from './sequence-media'
import { type BatchItemRow, type GroupRow, type JobRow, type JobStatus, JobStore } from './store'
import {
  type BatchHost,
  batchItem,
  expectOf,
  type JobExpect,
  outcomeOf,
  parseExpect,
  planChange,
  snapshotBatch,
  storeReviewedInput,
} from './batch'
import {
  canceledByOf,
  describeRecovery,
  modelOf,
  parseCalls,
  parseRecovery,
  type ProviderAbility,
  recoveryAfter,
  reviewError,
  type StoredRecovery,
  SYSTEM_CANCEL,
  USER_CANCEL,
} from './recovery'

/** 进度写回文档的最小间隔，避免高频同步 */
const PROGRESS_INTERVAL_MS = 500

/**
 * 常规媒体生成器：这些节点的输出就是一段媒体，重跑后可以只进候选等用户确认。
 * 分镜、序列、动画等结构化节点不在其中：它们的输出还要写回参数。
 * 语音识别、抠图这类加工节点也不在其中：它们的产出是分析结果，不是可选的媒体。
 */
const MEDIA_GENERATE_CAPABILITIES = new Set([
  'image.generate',
  'image.edit',
  'video.generate',
  'audio.speech',
  'audio.music',
  'audio.sfx',
])

/** 任务的取消事实保留在历史里；已取回并入库的具体结果仍可按输入键沿用。 */
function reusableResult(job: JobRow, resultId: string): boolean {
  if (job.status === 'succeeded') return true
  if (job.status !== 'canceled') return false
  const recovery = parseRecovery(job.recovery)
  return (
    (recovery.state === 'stored' || recovery.state === 'adopted') &&
    !!recovery.resultIds?.includes(resultId)
  )
}

export interface NodeRunsOptions {
  /** 同时运行的任务数上限（各平台另有自己的并发与频率限制） */
  concurrency?: number
  /** 可重试错误（限流、平台暂不可用、超时）的重试间隔；长度即最多重试次数 */
  retryDelaysMs?: number[]
}

interface ActiveJob {
  id: string
  canvasId: string
  nodeId: string
  ownerId: string
  groupId?: string
  ctrl: AbortController
  started: boolean
  /** 视频一等就是几分钟：不让它们占满全部名额 */
  slow?: boolean
  /** 执行器最近报告的进度（0–1） */
  progress?: number
  done: Promise<JobStatus>
  resolve(status: JobStatus): void
  /** 恢复操作（重新获取、核查后续查）发起的：节点上已有更新的运行时不改它的运行状态 */
  quiet?: boolean
  /** 结果一律只进候选历史（用户取消过的任务取回的结果） */
  held?: HeldReason
}

/**
 * 节点运行的任务队列。
 * - 每次运行是 SQLite 里的一条任务，状态和结果写回画布文档，经 Yjs 同步到所有客户端；
 * - 全局并发上限，排不上的任务在队列里等；可重试的错误按间隔自动重试；
 * - 服务退出时不取消远端任务，重启后从调用记录续跑，已完成的模型调用不重复提交；
 * - 整组运行（Frame）在服务端按连线的依赖调度：上游成功才跑下游，上游失败或取消时下游跳过，
 *   参数和输入都没变的节点直接沿用已有结果（缓存）。
 */
export class NodeRuns implements BatchHost {
  readonly store: JobStore
  private active = new Map<string, ActiveJob>()
  private byId = new Map<string, ActiveJob>()
  private queue: ActiveJob[] = []
  private running = 0
  private groups = new Map<string, { ctrl: AbortController; canvasId: string }>()
  private closed = false
  private listeners = new Set<(e: RunActivity) => void>()
  private jobsChanged = false
  private concurrency: number
  private slowRunning = 0
  private retryDelays: number[]
  readonly inputs: RunInputs

  sequenceMedia(ownerId: string, signal: AbortSignal) {
    return new SequenceMediaChecks(this.host, ownerId, signal)
  }

  constructor(
    private db: DB,
    readonly rooms: Rooms,
    private host: PluginHost,
    opts: NodeRunsOptions = {},
  ) {
    this.store = new JobStore(db)
    this.inputs = new RunInputs(host)
    this.concurrency = Math.max(1, opts.concurrency ?? 4)
    this.retryDelays = opts.retryDelaysMs ?? [2_000, 8_000]
    rooms.onDrop((id) => this.cancelCanvas(id))
    rooms.onLoad((id) => rooms.withDoc(id, (doc) => fillModels(doc, host)))
  }

  /** 订阅任务动态（桌面端用）；返回取消订阅 */
  onActivity(fn: (e: RunActivity) => void) {
    this.listeners.add(fn)
    // 启动时 recover 已经排上的任务：订阅后马上给一次当前计数
    this.jobsChange()
    return () => {
      this.listeners.delete(fn)
    }
  }

  private emit(e: RunActivity) {
    if (this.closed) return
    for (const fn of this.listeners) fn(e)
  }

  /** 队列有变化：同一轮里的多次变化合成一条 */
  private jobsChange() {
    if (this.jobsChanged || !this.listeners.size) return
    this.jobsChanged = true
    queueMicrotask(() => {
      this.jobsChanged = false
      const progress = [...this.byId.values()]
        .filter((a) => a.started && a.progress !== undefined)
        .map((a) => a.progress!)
      this.emit({
        type: 'jobs',
        queued: this.queue.length,
        running: this.running,
        progress: progress.length
          ? progress.reduce((sum, p) => sum + p, 0) / progress.length
          : undefined,
      })
    })
  }

  /** 节点名，没有时用节点类型的标题 */
  private titleOf(el: CanvasElement | undefined, fallback: string) {
    if (el?.name) return el.name
    const def = el?.nodeType ? this.host.registry.latestNode(el.nodeType)?.def : undefined
    return def?.title ?? fallback
  }

  private key(canvasId: string, nodeId: string) {
    return `${canvasId}/${nodeId}`
  }

  /** 批次批准后用户是否改过采用：有批准基线时对比采用结果与版本 */
  private adoptionOverridden(doc: PleinDoc, nodeId: string, item: BatchItemRow | undefined) {
    const baseline = parseAdoption(item?.adoption)
    if (!baseline) return false
    const el = doc.get(nodeId)
    return adoptionChanged(baseline, {
      result: el ? (currentResult(el)?.id ?? null) : null,
      revision: adoptionRevisionOf(doc, el),
    })
  }

  isRunning(canvasId: string, nodeId: string) {
    return this.active.has(this.key(canvasId, nodeId))
  }

  /**
   * 浏览器文档同步凭据：服务端文档必须已经包含客户端这一版（含删除）才能读取实际输入、提交任务。
   * 没带凭据时放行（旧客户端兼容）；带坏凭据说清楚，不猜。
   */
  assertSynced(canvasId: string, expectSnapshot?: string) {
    const expected = decodeSyncCredential(expectSnapshot)
    if (expected === undefined) return
    if (!expected)
      throw new NodeRunError('sync_invalid', '本机文档的同步凭据无效，请刷新页面后重试')
    const room = this.rooms.get(canvasId)
    if (!includesSnapshot(Y.snapshot(room.doc), expected))
      throw new NodeRunError('sync_pending', '本机改动还没有同步到服务端，请等同步完成后再操作')
  }

  // ── 单节点 ────────────────────────────────────────

  /** 开始运行（先进队列），立即返回运行 id；校验失败直接抛 NodeRunError */
  start(
    canvasId: string,
    nodeId: string,
    ownerId: string,
    groupId?: string,
    /** 批准的计划：执行前重新准备，对不上就不提交（见 JobExpect） */
    expect?: JobExpect,
    retryOf?: string,
    /** 批次批准时冻结的采用基线；缺省时按此刻的采用冻结（旧批次兼容） */
    adoption?: string,
  ): string {
    if (this.isRunning(canvasId, nodeId)) throw new NodeRunError('busy', '节点正在运行')
    return this.rooms.withDoc(canvasId, (doc) => {
      const el = doc.get(nodeId)
      if (el?.kind !== 'node' || !el.nodeType) throw new NodeRunError('not_found', '节点不存在')
      if (isAiAnalysisType(el.nodeType)) {
        if (!expect?.inputHash)
          throw new NodeRunError('review_required', 'AI 拉片必须重新预检并明确确认实际输入')
        if (this.store.countForNode(canvasId, nodeId) >= AI_ANALYSIS_LIMITS.jobsPerNode)
          throw new NodeRunError(
            'analysis_retry_limit',
            '此分析单元已有两次作业，请保留记录并明确建立新分析版本',
          )
        const unit = aiAnalysisUnit(el.nodeType, el.params)
        if (unit)
          for (const row of this.store.unsettledForType(canvasId, el.nodeType)) {
            if (row.node_id === nodeId) continue
            const original = parseFrozen(row.frozen)?.params ?? doc.get(row.node_id)?.params
            if (aiAnalysisUnit(el.nodeType, original) !== unit) continue
            const recovery = this.jobInfo(row, doc).recovery
            if (
              row.status === 'running' ||
              row.status === 'queued' ||
              (recovery &&
                !recovery.dismissed &&
                ['submit_unknown', 'remote_pending', 'fetch_failed'].includes(recovery.state))
            )
              throw new NodeRunError(
                'recovery_required',
                '同一采样或归纳单元的原作业尚待核查或取回，不能通过新节点绕过',
              )
          }
      }
      const previous = this.store.latestForNodes(canvasId, [nodeId])[0]
      const recovery = previous && this.jobInfo(previous, doc).recovery
      if (
        retryOf &&
        (previous?.id !== retryOf ||
          !['failed', 'canceled'].includes(previous.status) ||
          (el.run?.id && el.run.id !== retryOf) ||
          (recovery && recovery.state !== 'remote_failed'))
      )
        throw new NodeRunError('run_changed', '任务已变化，旧重试请求未执行')
      if (
        recovery &&
        !recovery.dismissed &&
        ['submit_unknown', 'remote_pending', 'fetch_failed'].includes(recovery.state)
      )
        throw new NodeRunError('recovery_required', '原任务尚待核查或取回，请先恢复或标记已处理')
      const id = newId('run')
      // 常规媒体重跑一个已经有采用结果的节点：受理时就定下「只进候选」并随任务持久化。
      // 取回、挂回、重新提交和重启都据此执行，不看返回时的当前采用。
      const candidateOnly =
        !groupId &&
        MEDIA_GENERATE_CAPABILITIES.has(
          this.host.registry.latestNode(el.nodeType)?.def?.capability ?? '',
        ) &&
        currentResult(el) !== undefined
      const storedExpect: JobExpect | undefined =
        expect || candidateOnly
          ? { ...expect, ...(candidateOnly ? { candidateOnly: true } : {}) }
          : undefined
      this.store.insert({
        id,
        ownerId,
        canvasId,
        nodeId,
        groupId,
        nodeType: el.nodeType,
        ...(storedExpect ? { expect: JSON.stringify(storedExpect) } : {}),
        // 受理时的采用身份：生成期间用户换了采用项，晚到的结果只进候选。
        // 批次批准时就冻结了的沿用那份基线：等待上游期间改选候选也不会被覆盖。
        adoption: adoption ?? adoptionSnapshot(doc, el, currentResult(el)?.id ?? null),
      })
      writeRun(doc, nodeId, { id, status: 'queued', at: Date.now() })
      this.enqueue({ id, canvasId, nodeId, ownerId, groupId, slow: el.nodeType === 'plein/video' })
      return id
    })
  }

  /**
   * 用户确认过实际输入后开始运行：重新准备，与确认时的 inputHash 不同就不运行，
   * 返回新的实际输入（changed）让界面展示差异；一致或没带 expect 时同 start。
   * 确认的哈希随任务存下，排队期间输入又变了，执行前复核时不提交
   */
  async startChecked(
    canvasId: string,
    nodeId: string,
    ownerId: string,
    expect?: string,
    retryOf?: string,
    expectSnapshot?: string,
  ): Promise<{ runId: string } | { changed: PreparedInput }> {
    this.assertSynced(canvasId, expectSnapshot)
    if (expect) {
      const now = await this.preview(canvasId, nodeId, ownerId)
      if (!now.inputHash || now.inputHash !== expect) return { changed: now }
    }
    return {
      runId: this.start(
        canvasId,
        nodeId,
        ownerId,
        undefined,
        expect ? { inputHash: expect } : undefined,
        retryOf,
      ),
    }
  }

  /** 节点的实际输入：最终提示词、参考图及顺序、音色、模型与有效参数；不调用付费生成 */
  async preview(
    canvasId: string,
    nodeId: string,
    ownerId: string,
    expectSnapshot?: string,
  ): Promise<PreparedInput> {
    this.assertSynced(canvasId, expectSnapshot)
    const lease = this.rooms.acquire(canvasId)
    const doc = createDoc(lease.room.doc, { origin: SYSTEM_ORIGIN })
    try {
      const el = doc.get(nodeId)
      if (el?.kind !== 'node' || !el.nodeType) throw new NodeRunError('not_found', '节点不存在')
      const input = (await this.inspect(doc, el, ownerId, new AbortController().signal, canvasId))
        .input
      return isAiAnalysisType(el.nodeType) &&
        this.store.countForNode(canvasId, nodeId) >= AI_ANALYSIS_LIMITS.jobsPerNode
        ? {
            ...input,
            status: 'blocked',
            blocked: [
              ...input.blocked,
              { code: 'prepare_failed', message: '此分析单元已有两次作业，请明确建立新版本' },
            ],
          }
        : input
    } finally {
      doc.destroy()
      lease.release()
    }
  }

  inspect(...args: Parameters<RunInputs['inspect']>) {
    return this.inputs.inspect(...args)
  }

  /**
   * 已有候选里按现在的输入生成过的那个（不含当前采用的）：重做时直接改用它，不调用平台。
   * 撤销修改后旧候选就又对得上了
   */
  cachedCandidate(el: CanvasElement, inspection: Inspection): string | undefined {
    const cur = currentResult(el)
    if (!cur) return undefined
    const candidates = (el.results ?? []).filter((r) => r.port === cur.port && r.id !== cur.id)
    const jobs = new Map(
      this.store.many([...new Set(candidates.map((r) => r.runId))]).map((j) => [j.id, j]),
    )
    return candidates.find((r) => {
      const job = jobs.get(r.runId)
      return !!job && reusableResult(job, r.id) && inspection.matches(job)
    })?.id
  }

  /**
   * 当前采用的结果是否按这份输入生成：产生它的那次运行的缓存键与现在的一致。
   * 早于任务记录的结果（没有对应任务）视为有效，与 isFresh 相同
   */
  resultMatches(el: CanvasElement, inspection: Inspection): boolean {
    const r = currentResult(el)
    if (!r) return false
    const job = this.store.get(r.runId)
    if (!job) return true
    return reusableResult(job, r.id) && inspection.matches(job)
  }

  // ── 批次快照用（见 batch.ts）────────────────────────

  /** 节点自身参数与实际模型的哈希（不含输入）：上游还没出结果时据此判断计划有没有变 */
  planKey(el: CanvasElement): string {
    const def = el.nodeType ? this.host.registry.latestNode(el.nodeType)?.def : undefined
    return this.inputs.cacheFor(el, { def, params: el.params, inputs: {} }).key()
  }

  /** 批次快照：整组运行启动时定下的目标、阶段、批准的输入与结局 */
  batchSnapshot(groupId: string, ownerId: string, page?: { offset: number; limit: number }) {
    const g = this.store.group(groupId)
    if (!g || g.owner_id !== ownerId) return null
    return { canvasId: g.canvas_id, items: this.store.batchItems(groupId, page).map(batchItem) }
  }

  batchItems(groupId: string, ownerId: string): BatchItem[] | null {
    return this.batchSnapshot(groupId, ownerId)?.items ?? null
  }

  /** 模型配的每次提交费用；没配时为空 */
  priceOf(model: PreparedInput['model']) {
    return modelEntry(this.host, model?.ref)?.spec?.price
  }

  /** 参数的显示名（节点声明里的 title），没有时用键名 */
  paramTitle(nodeType: string, key: string): string {
    const def = this.host.registry.latestNode(nodeType)?.def
    const shape = (def?.params as { shape?: Record<string, { meta?(): unknown }> } | undefined)
      ?.shape
    const meta = shape?.[key]?.meta?.() as { title?: string } | undefined
    return meta?.title ?? key
  }

  // ─────────────────────────────────────────────

  /** 等任务结束，返回最终状态 */
  wait(id: string): Promise<JobStatus> {
    const a = this.byId.get(id)
    if (a) return a.done
    return Promise.resolve(this.store.get(id)?.status ?? 'failed')
  }

  /** 取消；没有在跑的任务（例如服务重启过）时把残留的“运行中”标为已取消 */
  cancel(canvasId: string, nodeId: string, expectedRunId?: string) {
    const a = this.active.get(this.key(canvasId, nodeId))
    if (expectedRunId) {
      const current = a?.id ?? this.rooms.withDoc(canvasId, (doc) => doc.get(nodeId)?.run?.id)
      if (current !== expectedRunId)
        throw new NodeRunError('run_changed', '此节点已开始其他任务，旧停止请求未执行')
    }
    if (a) {
      if (a.started) a.ctrl.abort(USER_CANCEL)
      else {
        this.queue = this.queue.filter((q) => q !== a)
        this.rooms.withDoc(a.canvasId, (doc) =>
          this.finish(doc, a, 'canceled', undefined, { canceledBy: 'user' }),
        )
        this.release(a)
      }
      return
    }
    this.rooms.withDoc(canvasId, (doc) => {
      const run = doc.get(nodeId)?.run
      if (run && (run.status === 'running' || run.status === 'queued')) {
        writeRun(doc, nodeId, { ...run, status: 'canceled', at: Date.now() })
        const job = this.store.get(run.id)
        if (job && (job.status === 'queued' || job.status === 'running'))
          this.store.update(run.id, {
            status: 'canceled',
            finished_at: Date.now(),
            recovery: JSON.stringify(
              recoveryAfter('canceled', undefined, parseCalls(job.calls), { canceledBy: 'user' }),
            ),
          })
      }
    })
  }

  /** 画布被删除：停止它的整组运行和所有排队、运行中的任务，不再调用付费平台 */
  cancelCanvas(canvasId: string) {
    for (const g of this.groups.values()) if (g.canvasId === canvasId) g.ctrl.abort()
    for (const a of [...this.byId.values()]) {
      if (a.canvasId !== canvasId) continue
      if (a.started) a.ctrl.abort(SYSTEM_CANCEL)
      else {
        this.queue = this.queue.filter((q) => q !== a)
        this.store.update(a.id, { status: 'canceled', finished_at: Date.now() })
        a.resolve('canceled')
        this.release(a)
      }
    }
  }

  // ── 整组 ─────────────────────────────────────────

  /** 需要排队运行、装了执行器的节点；video 为 false 时不含输出视频的节点 */
  isJobNode(el: CanvasElement | undefined, video = true) {
    if (el?.kind !== 'node' || !el.nodeType) return false
    const def = this.host.registry.latestNode(el.nodeType)?.def
    if (!def || executionOf(def) !== 'job') return false
    if (!this.host.registry.executors.has(nodeKey(def.type, def.version))) return false
    return video || def.outputs[0]?.type !== 'video'
  }

  /** Frame 里要运行的节点；默认不含视频节点 */
  groupTargets(doc: PleinDoc, frameId: string, video: boolean): string[] {
    return doc
      .descendants(frameId)
      .filter((el) => this.isJobNode(el, video))
      .map((el) => el.id)
  }

  /**
   * 从一个节点出发运行，走和整组运行一样的调度与缓存：
   * - upstream（运行到此处）：它和它的上游，没改动的沿用；
   * - downstream（运行下游）：它自己总是重新运行，下游里输入变了的跟着重跑。
   */
  runFlow(
    canvasId: string,
    nodeId: string,
    ownerId: string,
    options: FlowRunOptions,
  ): GroupRunStarted {
    this.assertSynced(canvasId, options.expectSnapshot)
    const targets = this.rooms.withDoc(canvasId, (doc) => {
      if (doc.get(nodeId)?.kind !== 'node') throw new NodeRunError('not_found', '节点不存在')
      const graph = runGraph(doc)
      const around =
        options.scope === 'upstream' ? graph.ancestors(nodeId) : graph.descendants(nodeId)
      return [nodeId, ...around].filter((id) => this.isJobNode(doc.get(id)))
    })
    if (targets.length === 0)
      throw new NodeRunError(
        'invalid_input',
        options.scope === 'upstream' ? '这里没有需要运行的节点' : '下游没有需要运行的节点',
      )
    const id = newId('grp')
    const stored: StoredGroupOptions = {
      video: true,
      force: options.force,
      scope: options.scope,
      rerun: options.scope === 'downstream' ? [nodeId] : [],
    }
    this.store.insertGroup({ id, ownerId, canvasId, frameId: nodeId, options: stored, targets })
    void this.orchestrate(this.store.group(id)!)
    return { groupId: id, total: targets.length }
  }

  /**
   * 批量运行一组节点（如分镜编辑器里的「批量出分镜图」）：这些节点总是重新运行；
   * 它们 @ 引用的卡片的上游（连进卡片的定妆图）一起排进来、先跑，已有结果且没改过的沿用。
   * 不带其他上游：剧本、分镜改过也不在这里重跑，免得批量出图悄悄覆盖文本结果。
   */
  runBatch(
    canvasId: string,
    /** 发起批量的元素（分镜节点）：整组的进度和结束提示挂在它上面 */
    sourceId: string,
    nodeIds: string[],
    ownerId: string,
    expectSnapshot?: string,
  ): GroupRunStarted {
    this.assertSynced(canvasId, expectSnapshot)
    const targets = this.rooms.withDoc(canvasId, (doc) => {
      const picked = [...new Set(nodeIds)].filter((id) => this.isJobNode(doc.get(id)))
      const mentioned = new FlowGraph(mentionEdges(doc))
      const edges = new FlowGraph(executionEdges(doc))
      const before = new Set<string>()
      for (const id of picked)
        for (const card of mentioned.upstream(id))
          for (const up of edges.ancestors(card)) if (this.isJobNode(doc.get(up))) before.add(up)
      return [...before].filter((id) => !picked.includes(id)).concat(picked)
    })
    if (targets.length === 0) throw new NodeRunError('invalid_input', '没有需要运行的节点')
    const id = newId('grp')
    const stored: StoredGroupOptions = { video: true, force: false, rerun: nodeIds }
    this.store.insertGroup({ id, ownerId, canvasId, frameId: sourceId, options: stored, targets })
    void this.orchestrate(this.store.group(id)!)
    return { groupId: id, total: targets.length }
  }

  /** 按已审阅清单精确排队，不再隐式扩大目标；批准输入和依赖随组持久化。 */
  runReviewedBatch(
    canvasId: string,
    sourceId: string,
    ownerId: string,
    items: Array<{ nodeId: string; input: PreparedInput; expect: JobExpect }>,
  ): GroupRunStarted {
    if (!items.length) throw new NodeRunError('invalid_input', '清单中没有需要生成的项目')
    const id = newId('grp')
    const now = Date.now()
    const targets = items.map((item) => item.nodeId)
    // 批准这一刻冻结每个目标的采用身份：清单确认后用户再改选，结果按新选择处理
    const adoptions = this.rooms.withDoc(
      canvasId,
      (doc) =>
        new Map(
          items.map((item) => {
            const el = doc.get(item.nodeId)
            return [
              item.nodeId,
              adoptionSnapshot(doc, el, el ? (currentResult(el)?.id ?? null) : null) ?? null,
            ] as const
          }),
        ),
      new Map<string, string | null>(),
    )
    this.store.insertApprovedGroup(
      {
        id,
        ownerId,
        canvasId,
        frameId: sourceId,
        options: { video: true, force: false, scope: 'impact', rerun: targets },
        targets,
      },
      items.map((item, seq) => ({
        group_id: id,
        node_id: item.nodeId,
        seq,
        stage: 'run',
        reason: null,
        input_hash: item.expect.inputHash ?? null,
        adoption: adoptions.get(item.nodeId) ?? null,
        plan_hash: item.expect.planHash ?? null,
        deps: JSON.stringify(item.expect.deps ?? []),
        // Reviewed scope is approval metadata, never execution params or an inferred mapping.
        input: storeReviewedInput(item.input, item.expect.sequenceScope),
        frozen_hash: null,
        job_id: null,
        outcome: 'pending',
        result_id: null,
        updated_at: now,
      })),
    )
    void this.orchestrate(this.store.group(id)!)
    return { groupId: id, total: targets.length }
  }

  /**
   * 只运行在「查看影响」里勾选的节点，按依赖先后调度，不带它们的上下游。
   * 现在的结果还有效的沿用；已有候选里有按现在的输入生成过的直接改用它（如撤销修改之后），
   * 都不调用平台；force 时勾选的全部重新生成。
   */
  runImpact(
    canvasId: string,
    ownerId: string,
    options: ImpactRunOptions & { candidateOnly?: boolean },
  ): GroupRunStarted {
    this.assertSynced(canvasId, options.expectSnapshot)
    const targets = this.rooms.withDoc(canvasId, (doc) =>
      [...new Set(options.nodes)].filter((id) => this.isJobNode(doc.get(id))),
    )
    if (targets.length === 0) throw new NodeRunError('invalid_input', '没有需要运行的节点')
    const id = newId('grp')
    const stored: StoredGroupOptions = {
      video: true,
      force: options.force,
      scope: 'impact',
      candidates: !options.force,
      candidateOnly: options.candidateOnly,
    }
    this.store.insertGroup({
      id,
      ownerId,
      canvasId,
      frameId: targets[0]!,
      options: stored,
      targets,
    })
    void this.orchestrate(this.store.group(id)!)
    return { groupId: id, total: targets.length }
  }

  /**
   * 需要重跑的节点：当前结果的缓存键和现在算出的不一致的（参数或输入改了），
   * 以及它们下游已有结果的节点。正在运行的不算。
   */
  async staleNodes(canvasId: string, ownerId: string): Promise<StaleNodes> {
    const lease = this.rooms.acquire(canvasId)
    const doc = createDoc(lease.room.doc, { origin: SYSTEM_ORIGIN })
    try {
      const signal = new AbortController().signal
      const stale: string[] = []
      const staleRoots: string[] = []
      for (const el of doc.elements()) {
        if (!this.isJobNode(el) || !el.results?.length) continue
        if (!(await this.isFresh(doc, el, ownerId, signal))) {
          staleRoots.push(el.id)
          if (!this.isRunning(canvasId, el.id)) stale.push(el.id)
        }
      }
      const graph = runGraph(doc)
      const marked = new Set(staleRoots)
      const upstream: string[] = []
      for (const id of staleRoots) {
        for (const d of graph.descendants(id)) {
          const el = doc.get(d)
          if (marked.has(d) || !this.isJobNode(el) || !el?.results?.length) continue
          if (this.isRunning(canvasId, d)) continue
          marked.add(d)
          upstream.push(d)
        }
      }
      const kept: string[] = []
      for (const id of [...stale, ...upstream]) {
        const el = doc.get(id)
        if (el && (await this.isKept(canvasId, doc, el, ownerId, signal))) kept.push(id)
      }
      return { stale, upstream, kept }
    } finally {
      doc.destroy()
      lease.release()
    }
  }

  /** 整组运行 Frame：立即返回，进度看各节点状态，结果用 groupState 查询 */
  runGroup(
    canvasId: string,
    frameId: string,
    ownerId: string,
    options: GroupRunOptions,
  ): GroupRunStarted {
    this.assertSynced(canvasId, options.expectSnapshot)
    const targets = this.rooms.withDoc(canvasId, (doc) => {
      if (doc.get(frameId)?.kind !== 'frame') throw new NodeRunError('not_found', '分组框不存在')
      return this.groupTargets(doc, frameId, options.video)
    })
    const id = newId('grp')
    this.store.insertGroup({ id, ownerId, canvasId, frameId, options, targets })
    void this.orchestrate(this.store.group(id)!)
    return { groupId: id, total: targets.length }
  }

  groupState(id: string, ownerId: string): GroupRunState | null {
    const g = this.store.group(id)
    if (!g || g.owner_id !== ownerId) return null
    return groupState(g)
  }

  /** 任务面板：画布最近的任务和整组运行 */
  list(canvasId: string, limit = 100): JobList {
    const rows = this.store.recent(canvasId, limit)
    // 候选有没有被采用要看画布；画布读不出来时不给这部分
    const jobs =
      this.rooms.withDoc(canvasId, (doc) => rows.map((r) => this.jobInfo(r, doc)), null) ??
      rows.map((r) => this.jobInfo(r))
    const groups = this.store.recentGroups(canvasId, 20)
    const review = this.store.reviewCounts(groups.map((g) => g.id))
    return {
      jobs,
      groups: groups.map((g): GroupInfo => ({
        ...groupState(g),
        frameId: g.frame_id,
        scope: (JSON.parse(g.options) as StoredGroupOptions).scope ?? 'frame',
        ...(review.get(g.id) ? { review: review.get(g.id) } : {}),
        createdAt: g.created_at,
        finishedAt: g.finished_at ?? undefined,
      })),
    }
  }

  latestForNodes(canvasId: string, nodes: readonly string[]): LatestNodeJobs {
    const rows = this.store.latestForNodes(canvasId, nodes)
    return {
      jobs:
        this.rooms.withDoc(canvasId, (doc) => rows.map((row) => this.jobInfo(row, doc)), null) ??
        rows.map((row) => this.jobInfo(row)),
    }
  }

  ownedJob(canvasId: string, jobId: string, ownerId: string): JobRow | undefined {
    const row = this.store.get(jobId)
    return row?.owner_id === ownerId && row.canvas_id === canvasId ? row : undefined
  }

  /** 任务面板里的一条：执行记录加上恢复状态 */
  jobInfo(row: JobRow, doc?: PleinDoc): JobInfo {
    const model = modelOf(row)
    return { ...jobInfo(row), ...describeRecovery(row, { doc, provider: this.abilityOf(model) }) }
  }

  /** 平台在恢复上的能力：能不能按任务 ID 查询、有没有查询或幂等合同 */
  private abilityOf(ref: string | undefined): ProviderAbility | undefined {
    const providerId = ref ? parseModelRef(ref)?.provider : undefined
    const def = providerId ? this.host.registry.providers.get(providerId)?.def : undefined
    if (!providerId || !def) return undefined
    return {
      title: def.title,
      poll: !!def.poll,
      verify: !!def.lookup || !!def.idempotent,
      currentCredentialLabel: this.host.configs.credential(providerId)?.label,
    }
  }

  // ── 任务恢复 ─────────────────────────────────────

  /**
   * 处理一个需要恢复的任务（见 RecoverJobOptions）：重新获取、填任务 ID 续查、核查后重新提交、
   * 标记已处理。都按提交时冻结的输入执行；返回处理后的任务，任务不存在时返回 null
   */
  recoverJob(
    canvasId: string,
    jobId: string,
    ownerId: string,
    opt: RecoverJobOptions,
  ): JobInfo | null {
    const row = this.store.get(jobId)
    if (!row || row.canvas_id !== canvasId || row.owner_id !== ownerId) return null
    const view = this.rooms.withDoc(canvasId, (doc) => this.jobInfo(row, doc))
    const rec = view.recovery
    const stored = parseRecovery(row.recovery)
    if (opt.action === 'dismiss') {
      const keys = Object.keys(JSON.parse(row.calls || '{}'))
      this.store.manualRecovery(jobId, 'dismiss', keys, {
        recovery: JSON.stringify({ ...stored, dismissed: true }),
      })
      return this.jobInfo(this.store.get(jobId)!)
    }
    if (this.isRunning(canvasId, row.node_id))
      throw new NodeRunError('busy', '节点正在运行，等它结束后再处理')
    const calls = JSON.parse(row.calls || '{}') as Record<string, CallRecord>
    const unknown = Object.keys(calls).filter(
      (k) => calls[k]!.state === 'unknown' || calls[k]!.state === 'submitting',
    )
    if (opt.action === 'refetch') {
      if (!rec?.refetchable)
        throw new NodeRunError('invalid_input', rec?.note ?? '这个任务没有可以重新获取的结果')
    } else {
      if (opt.action === 'resubmit' && rec?.credentialLost?.voice)
        throw new NodeRunError(
          'invalid_input',
          `音色「${rec.credentialLost.voice}」所属的 Key 已失效，请改用其他音色或重新复刻后再运行`,
        )
      if (opt.action === 'resubmit' && rec?.credentialLost && opt.credentialChange !== true)
        throw new NodeRunError('invalid_input', '原来的 Key 已不可用，重新提交需要确认改用当前 Key')
      const credentialResubmit =
        opt.action === 'resubmit' &&
        !!rec?.credentialLost &&
        !rec.credentialLost.voice &&
        (rec.state === 'remote_pending' || rec.state === 'fetch_failed')
      if (!credentialResubmit && (rec?.state !== 'submit_unknown' || !unknown.length))
        throw new NodeRunError('invalid_input', '这个任务的提交状态不是未知')
      if (opt.action === 'attach') {
        if (!rec.attachable || !row.frozen)
          throw new NodeRunError('invalid_input', '这个平台不支持按任务 ID 查询，无法接着取结果')
      }
      const keys = credentialResubmit
        ? Object.keys(calls).filter((key) => calls[key]!.state !== 'done')
        : unknown
      this.store.manualRecovery(
        jobId,
        opt.action,
        keys,
        {
          status: 'queued',
          error: null,
          finished_at: null,
          recovery: stored.canceledBy ? JSON.stringify({ canceledBy: stored.canceledBy }) : null,
        },
        opt.action === 'attach' ? opt.remoteId : undefined,
      )
    }
    // 只有「核查后重新提交」是新的受理时点：refetch / attach 都只是把同一次作业取回来，
    // 不能据此覆盖运行期间用户改过的采用选择；沿用原受理时冻结的采用凭据。
    // 采用基线和「只进候选」策略是同一次受理的两半，重新提交时一起按当前采用重算：
    // 只刷基线的话，核查期间手工采用的候选会被新结果静默替换。
    if (opt.action === 'resubmit') {
      const accepted = this.rooms.withDoc(canvasId, (doc) => {
        const node = doc.get(row.node_id)
        return {
          adoption: adoptionSnapshot(doc, node, node ? (currentResult(node)?.id ?? null) : null),
          candidateOnly:
            !row.group_id &&
            !!node &&
            MEDIA_GENERATE_CAPABILITIES.has(
              this.host.registry.latestNode(node.nodeType ?? '')?.def?.capability ?? '',
            ) &&
            currentResult(node) !== undefined,
        }
      })
      if (accepted !== undefined) {
        const { candidateOnly: _previous, ...rest } = parseExpect(row.expect) ?? {}
        const expect: JobExpect = accepted.candidateOnly ? { ...rest, candidateOnly: true } : rest
        this.store.update(jobId, {
          adoption: accepted.adoption,
          expect: Object.keys(expect).length ? JSON.stringify(expect) : null,
        })
      }
    }
    this.resume(row, stored, opt.action !== 'refetch')
    return this.jobInfo(this.store.get(jobId)!)
  }

  /** 按调用记录重新执行一个已结束的任务（不新建任务，结果和费用都记在原任务上） */
  private resume(row: JobRow, stored: StoredRecovery, prepared = false) {
    const canceled = stored.canceledBy === 'user' || row.status === 'canceled'
    if (!prepared)
      this.store.update(row.id, {
        status: 'queued',
        error: null,
        finished_at: null,
        recovery: stored.canceledBy ? JSON.stringify({ canceledBy: stored.canceledBy }) : null,
      })
    this.enqueue({
      id: row.id,
      canvasId: row.canvas_id,
      nodeId: row.node_id,
      ownerId: row.owner_id,
      groupId: row.group_id ?? undefined,
      slow: row.node_type === 'plein/video',
      quiet: true,
      ...(canceled ? { held: 'canceled' as const } : {}),
    })
  }

  /** 取消整组：停止调度，组内正在跑和排队的任务一起取消 */
  cancelGroup(id: string, ownerId: string): boolean {
    const g = this.store.group(id)
    if (!g || g.owner_id !== ownerId) return false
    this.groups.get(id)?.ctrl.abort()
    for (const a of [...this.byId.values()]) {
      if (a.groupId === id) this.cancel(a.canvasId, a.nodeId)
    }
    return true
  }

  private async orchestrate(g: GroupRow) {
    const ctrl = new AbortController()
    this.groups.set(g.id, { ctrl, canvasId: g.canvas_id })
    const options = JSON.parse(g.options) as StoredGroupOptions
    const rerun = new Set(options.rerun ?? [])
    const lease = this.rooms.acquire(g.canvas_id)
    const doc = createDoc(lease.room.doc, { origin: SYSTEM_ORIGIN })
    try {
      const targets = (JSON.parse(g.targets) as string[]).filter((id) => doc.get(id))
      const graph = runGraph(doc)
      // 批次快照：启动时（重启后继续时已经有了）定下每个目标的阶段、批准的输入和待解析依赖
      if (!this.store.batchItems(g.id).length) {
        try {
          await snapshotBatch(
            this,
            g,
            doc,
            targets,
            graph,
            {
              force: options.force,
              rerun,
              // 用户确认保留的结果也按沿用记（按影响运行时除外）
              kept:
                options.scope === 'impact'
                  ? undefined
                  : (el, inspection) =>
                      this.isKept(g.canvas_id, doc, el, g.owner_id, ctrl.signal, inspection),
            },
            ctrl.signal,
          )
        } catch (error) {
          // 没有批准输入就不能继续提交；关闭或删除时由既有恢复/清理流程接管。
          if (this.closed || !this.store.group(g.id)) return
          const canceled = ctrl.signal.aborted
          const reason = canceled
            ? '批次已取消'
            : `批次输入检查失败，请重新检查后运行：${(error as Error).message}`
          try {
            this.store.insertBatchItems(
              targets.map((nodeId, seq) => ({
                group_id: g.id,
                node_id: nodeId,
                seq,
                stage: 'blocked',
                reason,
                input_hash: null,
                adoption: null,
                plan_hash: null,
                deps: '[]',
                input: null,
                frozen_hash: null,
                job_id: null,
                outcome: canceled ? 'canceled' : 'review',
                result_id: null,
                updated_at: Date.now(),
              })),
            )
          } catch (recordError) {
            console.error(`[runs] 批次 ${g.id} 的检查失败明细尚未写入`, recordError)
          }
          try {
            this.finishGroup(g, doc, canceled ? 'canceled' : 'done', {
              succeeded: 0,
              cached: 0,
              failed: canceled ? 0 : targets.length,
              canceled: canceled ? targets.length : 0,
              skipped: 0,
            })
          } catch (recordError) {
            // 数据库仍不可写时只能停止执行并保留诊断，不能伪造已持久化的结束事实。
            console.error(`[runs] 批次 ${g.id} 已停止，结束状态尚未写入`, recordError)
          }
          return
        }
      }
      const settle = (nodeId: string, outcome: BatchItem['outcome'], resultId?: string) =>
        this.store.updateBatchItem(g.id, nodeId, {
          outcome,
          ...(resultId ? { result_id: resultId } : {}),
        })
      const step = async (nodeId: string): Promise<StepOutcome> => {
        if (ctrl.signal.aborted) return 'canceled'
        const el = doc.get(nodeId)
        if (!el) {
          this.store.updateBatchItem(g.id, nodeId, { outcome: 'failed', reason: '节点已删除' })
          return 'failed'
        }
        const requireReview = (resultId?: string): StepOutcome => {
          this.store.updateBatchItem(g.id, nodeId, {
            outcome: 'review',
            reason: '动态合成候选尚未采用，请审看并采用后再运行下游',
            ...(resultId ? { result_id: resultId } : {}),
          })
          return 'failed'
        }
        // 重启后成功的渲染仍可能是待审候选，不能把旧采用项放行到下游。
        const completed = this.store.succeededInGroup(g.id, nodeId)
        if (completed) {
          if (el.nodeType === MOTION_TYPE && currentResult(el)?.runId !== completed.id)
            return requireReview(parseRecovery(completed.recovery).resultIds?.[0])
          return 'succeeded'
        }
        const item = this.store.batchItem(g.id, nodeId)
        let jobId = this.active.get(this.key(g.canvas_id, nodeId))?.id
        if (options.candidateOnly && jobId && this.store.get(jobId)?.group_id !== g.id) {
          this.store.updateBatchItem(g.id, nodeId, {
            outcome: 'review',
            reason: '节点已有其他运行，请等待完成后重新检查候选方案',
          })
          return 'failed'
        }
        if (!jobId) {
          const reuse = !options.force && !rerun.has(nodeId)
          if (reuse && (await this.isFresh(doc, el, g.owner_id, ctrl.signal))) {
            settle(nodeId, 'cached', currentResult(el)?.id)
            return 'cached'
          }
          // 用户确认保留的过期结果：整组运行不花钱重跑；在「查看影响」里勾选了才重做
          if (
            reuse &&
            options.scope !== 'impact' &&
            (await this.isKept(g.canvas_id, doc, el, g.owner_id, ctrl.signal))
          ) {
            settle(nodeId, 'cached', currentResult(el)?.id)
            return 'cached'
          }
          if (options.candidates && reuse) {
            const now = await this.inspect(doc, el, g.owner_id, ctrl.signal, g.canvas_id)
            const hit = this.cachedCandidate(el, now)
            if (hit) {
              if (el.nodeType === MOTION_TYPE) return requireReview(hit)
              // 批次批准后用户改过采用：缓存的候选不能顶替人工选择，
              // 也不能把这次算成「沿用了缓存」——那会让下游拿着未采用的候选 id 获得提交授权
              if (this.adoptionOverridden(doc, nodeId, item)) {
                this.store.updateBatchItem(g.id, nodeId, {
                  outcome: 'review',
                  reason: '缓存候选与当前采用不一致，请审看后再决定是否采用',
                })
                return 'failed'
              }
              if (!options.candidateOnly) adoptResult(doc, nodeId, hit)
              settle(nodeId, 'cached', hit)
              return 'cached'
            }
          }
          // 判断新旧要等一会儿，期间另一组可能已经发起了同一个节点（几组共用一张定妆图）：跟着等它
          if (options.candidateOnly && this.isRunning(g.canvas_id, nodeId)) {
            this.store.updateBatchItem(g.id, nodeId, {
              outcome: 'review',
              reason: '节点已有其他运行，请等待完成后重新检查候选方案',
            })
            return 'failed'
          }
          jobId =
            this.active.get(this.key(g.canvas_id, nodeId))?.id ??
            this.start(
              g.canvas_id,
              nodeId,
              g.owner_id,
              g.id,
              item ? expectOf(item) : undefined,
              undefined,
              item?.adoption ?? undefined,
            )
          this.store.updateBatchItem(g.id, nodeId, { job_id: jobId, outcome: 'running' })
        }
        const status = await this.wait(jobId)
        const job = this.store.get(jobId)
        const outcome = outcomeOf(job)
        const now = doc.get(nodeId)
        settle(
          nodeId,
          outcome,
          outcome === 'succeeded'
            ? (parseRecovery(job?.recovery).resultIds?.[0] ?? (now && currentResult(now)?.id))
            : undefined,
        )
        if (status === 'succeeded') {
          if (now?.nodeType === MOTION_TYPE && currentResult(now)?.runId !== jobId)
            return requireReview(parseRecovery(job?.recovery).resultIds?.[0])
          return 'succeeded'
        }
        return status === 'canceled' ? 'canceled' : 'failed'
      }
      // @ 引用带来的依赖是软的：参考图出不来（比如被平台审核拦下）时，镜头保留引用名称照常出，不追加文字设定
      const deps = graph.dependencies(targets)
      const hard = new FlowGraph(executionEdges(doc)).dependencies(targets)
      const soft = new Map(
        [...deps].map(([id, ups]) => [id, new Set([...ups].filter((u) => !hard.get(id)?.has(u)))]),
      )
      const r = await runDag(hard, step, { signal: ctrl.signal, soft })
      if (this.closed) return
      for (const id of r.skipped)
        this.store.updateBatchItem(g.id, id, {
          outcome: 'skipped',
          reason: '上游失败或取消，没有运行',
        })
      for (const id of r.canceled)
        if (this.store.batchItem(g.id, id)?.outcome === 'pending')
          this.store.updateBatchItem(g.id, id, { outcome: 'canceled' })
      const status = ctrl.signal.aborted ? 'canceled' : 'done'
      // 待审阅不是失败：输入变了没提交、候选还没采用，都单列出来等审看。
      const review = this.store.batchItems(g.id).filter((item) => item.outcome === 'review').length
      const summary = {
        succeeded: r.succeeded.length,
        cached: r.cached.length,
        failed: Math.max(0, r.failed.length - review),
        ...(review ? { review } : {}),
        canceled: r.canceled.length,
        skipped: r.skipped.length,
      }
      this.finishGroup(g, doc, status, summary)
    } finally {
      this.groups.delete(g.id)
      doc.destroy()
      lease.release()
    }
  }

  private finishGroup(
    group: GroupRow,
    doc: PleinDoc,
    status: 'done' | 'canceled',
    summary: GroupRunSummary,
  ) {
    this.store.finishGroup(group.id, status, summary)
    this.emit({
      type: 'group-finished',
      canvasId: group.canvas_id,
      frameId: group.frame_id,
      title: this.titleOf(doc.get(group.frame_id), '分组'),
      status,
      summary,
    })
  }

  /**
   * 用户在「查看影响」里确认保留了当前结果：决定时的输入和采用的结果都还是现在这样才算。
   * 不改缓存有效性，结果仍算过期；整组运行据此不重跑它，按影响运行时勾选了照样重做
   */
  private async isKept(
    canvasId: string,
    doc: PleinDoc,
    el: CanvasElement,
    ownerId: string,
    signal: AbortSignal,
    inspection?: Inspection,
  ) {
    const d = this.store.decisions(canvasId).find((x) => x.node_id === el.id && !x.revoked_at)
    if (!d || currentResult(el)?.id !== d.result_id) return false
    const now = inspection ?? (await this.inspect(doc, el, ownerId, signal, canvasId))
    return now.input.inputHash === d.input_hash
  }

  /**
   * 节点当前采用的结果是否仍然有效：产生它的那次运行的缓存键与现在算出的一致。
   * 早于任务记录的结果（没有对应任务）视为有效，避免升级后整组重跑。
   */
  async isFresh(doc: PleinDoc, el: CanvasElement, ownerId: string, signal: AbortSignal) {
    const r = currentResult(el)
    if (!r) return false
    const job = this.store.get(r.runId)
    if (!job) return true
    if (!reusableResult(job, r.id) || !job.cache_key) return false
    try {
      const prepared = await this.inputs.prepare(doc, el, ownerId, signal, job.canvas_id)
      return this.inputs.keyMatches(el, prepared, job)
    } catch {
      return false
    }
  }

  // ── 启动与退出 ────────────────────────────────────

  /** 服务启动时接着跑上次没结束的任务和整组运行 */
  recover() {
    for (const row of this.store.active()) {
      // 用户取消过、又去取回结果的任务：照旧只进候选，不动节点上更新的运行状态
      const canceled = parseRecovery(row.recovery).canceledBy === 'user'
      const ok = this.rooms.withDoc(
        row.canvas_id,
        (doc) => {
          const el = doc.get(row.node_id)
          if (el?.kind !== 'node') return false
          if (!el.run || el.run.id === row.id)
            writeRun(doc, row.node_id, {
              id: row.id,
              status: 'queued',
              message: '服务重启后继续',
              at: Date.now(),
            })
          return { quiet: !!el.run && el.run.id !== row.id }
        },
        false,
      )
      if (!ok) {
        this.store.update(row.id, {
          status: 'canceled',
          finished_at: Date.now(),
          recovery: JSON.stringify(
            recoveryAfter('canceled', undefined, parseCalls(row.calls), { canceledBy: 'system' }),
          ),
        })
        continue
      }
      this.store.update(row.id, { status: 'queued' })
      this.enqueue({
        id: row.id,
        canvasId: row.canvas_id,
        nodeId: row.node_id,
        ownerId: row.owner_id,
        groupId: row.group_id ?? undefined,
        slow: row.node_type === 'plein/video',
        ...(ok.quiet || canceled ? { quiet: true } : {}),
        ...(canceled ? { held: 'canceled' as const } : {}),
      })
    }
    for (const g of this.store.activeGroups()) void this.orchestrate(g)
  }

  /** 服务退出：停止调度，中止正在跑的任务但保留“运行中”，重启后由 recover 续跑 */
  close() {
    this.closed = true
    this.queue = []
    for (const g of this.groups.values()) g.ctrl.abort()
    for (const a of this.byId.values()) a.ctrl.abort(SHUTDOWN)
  }

  // ── 队列 ─────────────────────────────────────────

  private enqueue(
    job: Pick<
      ActiveJob,
      'id' | 'canvasId' | 'nodeId' | 'ownerId' | 'groupId' | 'quiet' | 'held' | 'slow'
    >,
  ) {
    let resolve!: (s: JobStatus) => void
    const done = new Promise<JobStatus>((r) => {
      resolve = r
    })
    const a: ActiveJob = { ...job, ctrl: new AbortController(), started: false, done, resolve }
    this.active.set(this.key(a.canvasId, a.nodeId), a)
    this.byId.set(a.id, a)
    this.queue.push(a)
    this.pump()
    this.jobsChange()
  }

  private pump() {
    // 名额多时留几个给画面、配音：一边等视频，一边还能重画别的镜头
    const slowLimit = this.concurrency >= 8 ? this.concurrency - 4 : this.concurrency
    while (!this.closed && this.running < this.concurrency) {
      const at = this.queue.findIndex((job) => !job.slow || this.slowRunning < slowLimit)
      if (at < 0) break
      const [a] = this.queue.splice(at, 1) as [ActiveJob]
      if (a.slow) this.slowRunning++
      a.started = true
      this.running++
      void this.execute(a)
        // 画布刚被删除时拿不到房间：记为取消，不留未处理的 rejection
        .catch(() => a.resolve('canceled'))
        .finally(() => {
          this.running--
          if (a.slow) this.slowRunning--
          this.release(a)
          this.pump()
        })
    }
  }

  private release(a: ActiveJob) {
    if (this.active.get(this.key(a.canvasId, a.nodeId)) === a)
      this.active.delete(this.key(a.canvasId, a.nodeId))
    this.byId.delete(a.id)
    this.jobsChange()
  }

  private finish(
    doc: PleinDoc,
    a: ActiveJob,
    status: JobStatus,
    err?: unknown,
    extra?: StoredRecovery,
  ) {
    const at = Date.now()
    const error = err === undefined ? undefined : (err as Error).message
    // 提交状态未知、保存失败按步骤给原因，不按平台错误码（那只是表面的网络错误）
    const stage = stageOf(err)
    const errorCode =
      stage === 'submit_unknown' || stage === 'fetch_failed'
        ? stage
        : typeof (err as { code?: unknown })?.code === 'string'
          ? (err as { code: string }).code
          : undefined
    const recovery = recoveryAfter(status, err, parseCalls(this.store.get(a.id)?.calls), extra)
    this.store.update(a.id, {
      status,
      error: error ?? null,
      finished_at: at,
      recovery: recovery ? JSON.stringify(recovery) : null,
    })
    const el = doc.get(a.nodeId)
    if (el && (!a.quiet || el.run?.id === a.id || !el.run))
      writeRun(doc, a.nodeId, { id: a.id, status, error, errorCode, at })
    a.resolve(status)
    this.emit({
      type: 'job-finished',
      canvasId: a.canvasId,
      nodeId: a.nodeId,
      groupId: a.groupId,
      title: this.titleOf(el, '节点'),
      status,
      error,
    })
  }

  private async execute(a: ActiveJob) {
    // 任务可能跑几分钟；持有租约，期间关掉画布标签页也不会卸载文档、丢掉结果
    const lease = this.rooms.acquire(a.canvasId)
    const doc = createDoc(lease.room.doc, { origin: SYSTEM_ORIGIN })
    const signal = a.ctrl.signal
    try {
      const el = doc.get(a.nodeId)
      if (el?.kind !== 'node' || !el.nodeType)
        return this.finish(doc, a, 'canceled', undefined, { canceledBy: 'system' })
      const startedAt = Date.now()
      this.store.update(a.id, { status: 'running', started_at: startedAt })
      const base = { id: a.id, status: 'running', startedAt } as const
      // 恢复操作发起的：节点上已经有更新的运行时不动它的状态
      const own = !a.quiet || !el.run || el.run.id === a.id
      if (own) writeRun(doc, a.nodeId, { ...base, progress: 0, at: startedAt })

      for (;;) {
        const attempts = (this.store.get(a.id)?.attempts ?? 0) + 1
        this.store.update(a.id, { attempts })
        try {
          const done = await this.runOnce(
            doc,
            a,
            signal,
            attempts > 1 ? { ...base, attempt: attempts } : base,
            own,
          )
          // 取消后才返回的结果：入库待采用，任务仍算已取消
          if (done.held === 'canceled')
            return this.finish(doc, a, 'canceled', undefined, {
              ...done,
              canceledBy: canceledByOf(signal.reason),
            })
          return this.finish(doc, a, 'succeeded', undefined, done)
        } catch (err) {
          if (signal.reason === SHUTDOWN) return a.resolve('running')
          if (signal.aborted)
            return this.finish(doc, a, 'canceled', err, { canceledBy: canceledByOf(signal.reason) })
          if (stageOf(err) === 'remote_canceled')
            return this.finish(
              doc,
              a,
              'canceled',
              err,
              a.held === 'canceled' ? { canceledBy: 'user' } : undefined,
            )
          const delay = isAiAnalysisType(el.nodeType) ? undefined : this.retryDelays[attempts - 1]
          if (!retryable(err) || delay === undefined) return this.finish(doc, a, 'failed', err)
          const now = Date.now()
          if (own)
            writeRun(doc, a.nodeId, {
              ...base,
              phase: 'retrying',
              message: (err as Error).message,
              retryAt: now + delay,
              attempt: attempts,
              at: now,
            })
          try {
            await sleep(delay, signal)
          } catch {
            if (signal.reason === SHUTDOWN) return a.resolve('running')
            return this.finish(doc, a, 'canceled', err, { canceledBy: canceledByOf(signal.reason) })
          }
        }
      }
    } catch (err) {
      // 写文档或数据库本身出错：任务记为失败，不让队列卡住
      if (!this.closed) this.finish(doc, a, 'failed', err)
      else a.resolve('failed')
    } finally {
      doc.destroy()
      lease.release()
    }
  }

  /**
   * 单节点重跑一个「已经有采用结果」的节点时，新结果只进候选，等用户确认。
   *
   * 只针对常规媒体生成器：分镜、序列、动画这些结构化节点的输出要写回参数
   * （applyOutputs），让它们停在待采用会把参数留在旧值上，所以照旧自动采用。
   * 明确批量运行的流水线同理：用户已经批准了那批结果。
   */
  private rerunHoldsCandidate(
    def: NodeDefinition | undefined,
    group: GroupRow | undefined,
    expect: JobExpect | undefined,
  ): boolean {
    // 恢复、挂回同一个作业只是把同一次执行接着做完，不是用户又点了一次生成：
    // 只看受理时持久化的策略（核查后重新提交会重新受理并重算），不看 quiet，也不读返回时的当前采用。
    // 旧任务没有这个字段：保持原来的自动采用。
    if (group) return false
    if (!MEDIA_GENERATE_CAPABILITIES.has(def?.capability ?? '')) return false
    return expect?.candidateOnly === true
  }

  /**
   * 执行一次：收集输入、核对批准的计划、冻结输入、调执行器、写回结果。
   * 已经调用过平台（重启、重试、重新获取）时按冻结的输入接着做，不再读画布：
   * 输入改过也不会让调用对不上记录而重新提交。返回结果是否被采用
   */
  private async runOnce(
    doc: PleinDoc,
    a: ActiveJob,
    signal: AbortSignal,
    base: Omit<NodeRun, 'at'>,
    own = true,
  ): Promise<StoredRecovery & { held?: HeldReason }> {
    const el = doc.get(a.nodeId)
    if (!el?.nodeType) throw new NodeRunError('not_found', '节点不存在')
    const row = this.store.get(a.id)
    const def = this.host.registry.latestNode(el.nodeType)?.def
    let frozen = parseFrozen(row?.frozen)
    if (el.nodeType === SEQUENCE_TYPE && !frozen && (row?.attempts ?? 0) > 1)
      throw reviewError('旧序列任务缺少冻结输入，不能从当前序列猜测原版本')
    // Local job executors have no provider journal; their frozen inputs still define recovery.
    // 动态合成也是本地 job，它的冻结输入同样决定恢复时用的是哪一版参数。
    const frozenLocalJob = def?.execution === 'job' && !def.capability
    const frozenAiRecovery =
      isAiAnalysisType(el.nodeType) &&
      (JSON.parse(row?.call_history || '[]') as Array<{ kind: string }>).some(
        (event) => event.kind === 'manual_resubmit',
      )
    const frozenSequenceRecovery =
      !!parseExpect(row?.expect)?.sequenceScope &&
      (JSON.parse(row?.call_history || '[]') as Array<{ kind: string }>).some(
        (event) => event.kind === 'manual_resubmit',
      )
    if (
      !frozen ||
      (!parseCalls(row?.calls).length &&
        !frozenLocalJob &&
        !frozenAiRecovery &&
        !frozenSequenceRecovery)
    ) {
      const prepared = await this.inputs.prepare(doc, el, a.ownerId, signal, a.canvasId)
      // 实际输入随任务存下来：降级、舍弃的参考图和所用模型以后查得到
      const input = this.inputs.summarize(el, prepared)
      this.store.update(a.id, { input: JSON.stringify(input) })
      // 付费节点：实际输入相对批准的计划变了（排队期间改过、批次里上游换了来源）就不提交
      const expect = parseExpect(row?.expect)
      if (expect && def?.capability) {
        const reason = planChange(
          expect,
          { inputHash: input.inputHash, planHash: this.planKey(el) },
          { doc, groupId: a.groupId, store: this.store },
        )
        if (reason) throw reviewError(reason)
        if (expect.sequenceScope) {
          const problem = await this.sequenceMedia(a.ownerId, signal).scopeProblem(
            doc,
            a.canvasId,
            expect.sequenceScope,
          )
          if (problem) throw reviewError(problem)
          signal.throwIfAborted()
          const changed = planChange(
            expect,
            { inputHash: input.inputHash, planHash: this.planKey(doc.get(a.nodeId)!) },
            { doc, groupId: a.groupId, store: this.store },
          )
          if (changed) throw reviewError(changed)
        }
      }
      // 必需参考用不上：不提交，免得花钱生成一张缺了关键角色或道具的图
      if (input.blocked.length)
        throw new NodeRunError('invalid_input', input.blocked.map((b) => b.message).join('；'))
      const original = executionOrigin(frozen?.executionOrigin)
        ? { ...frozen.executionOrigin }
        : !frozen &&
            row?.attempts === 1 &&
            !parseCalls(row.calls).length &&
            !(JSON.parse(row.call_history || '[]') as unknown[]).length
          ? { canvasId: a.canvasId, nodeId: a.nodeId, runId: a.id }
          : undefined
      frozen = {
        nodeVersion: el.nodeVersion ?? def?.version,
        ...(original ? { executionOrigin: original } : {}),
        ...(outputEvidence(frozen?.outputEvidence)
          ? { outputEvidence: frozen.outputEvidence }
          : !frozen && original
            ? { outputEvidence: { version: 1 as const, publications: [] } }
            : {}),
        params: prepared.params,
        inputs: prepared.inputs,
        inputHash: input.inputHash,
        ...(['plein/sequence', 'plein/animatic'].includes(el.nodeType)
          ? { deliveryOrigins: freezeDeliveryOrigins(doc, prepared.inputs) }
          : {}),
      }
      this.store.update(a.id, { frozen: JSON.stringify(frozen) })
      if (a.groupId)
        this.store.updateBatchItem(a.groupId, a.nodeId, { frozen_hash: input.inputHash ?? null })
    }
    const provenVersion = frozen.nodeVersion ?? parseInput(row?.input ?? null)?.nodeVersion
    if (
      el.nodeType === SEQUENCE_TYPE &&
      (!Number.isInteger(provenVersion) || !provenVersion || provenVersion < 1)
    )
      throw reviewError('旧序列任务缺少可验证的冻结节点版本，请重新审阅后运行')
    if (
      el.nodeType === SEQUENCE_TYPE &&
      frozen.nodeVersion !== undefined &&
      parseInput(row?.input ?? null)?.nodeVersion !== undefined &&
      frozen.nodeVersion !== parseInput(row?.input ?? null)!.nodeVersion
    )
      throw reviewError('旧序列任务的冻结版本证据冲突，请重新审阅')
    const prepared: Prepared = { def, params: frozen.params, inputs: frozen.inputs }
    // 运行中的状态：进度、执行器提示和调用平台的阶段合在一起写回文档
    const live: Omit<NodeRun, 'at'> = { ...base }
    let lastProgress = 0
    const outputs = await this.host.runNode({
      type: el.nodeType,
      version: provenVersion ?? el.nodeVersion ?? 1,
      params: prepared.params,
      inputs: prepared.inputs,
      ownerId: a.ownerId,
      signal,
      journal: this.store.journal(a.id, a.ownerId),
      execution: { canvasId: a.canvasId, nodeId: a.nodeId, runId: a.id },
      onExternalSync: (binding: ExternalSyncBinding) => {
        linkStore(this.db, a.canvasId).save({
          canvasId: a.canvasId,
          provider: binding.provider,
          target: binding.target,
          localId: a.nodeId,
          remoteId: binding.remoteId,
          operationId: binding.operationId,
          baseline: { title: binding.title, text: binding.text },
        })
      },
      onProgress: (progress, message) => {
        const now = Date.now()
        if (now - lastProgress < PROGRESS_INTERVAL_MS) return
        lastProgress = now
        a.progress = progress
        this.jobsChange()
        Object.assign(live, { progress, message })
        if (own) writeRun(doc, el.id, { ...live, at: now })
      },
      // 阶段变化不多，立即写回，界面上排队、生成、下载结果的切换不滞后
      onStage: ({ phase, via }) => {
        if (live.phase === phase && live.via === via) return
        Object.assign(live, { phase, via })
        if (own) writeRun(doc, el.id, { ...live, at: Date.now() })
      },
    })
    const at = Date.now()
    const original = executionOrigin(frozen.executionOrigin) ? frozen.executionOrigin : undefined
    const evidence = outputEvidence(frozen.outputEvidence) ? frozen.outputEvidence : undefined
    const after = this.store.get(a.id)
    const call = outputCall(after, frozen, frozenLocalJob)
    const callIdentity = call && canonicalHash(call)
    const publication = evidence?.publications.find(
      (publication) => publication.callIdentity === callIdentity,
    )
    const mayCreate = !!(
      original &&
      call &&
      !publication &&
      ((evidence && evidence.publications.length === 0) || newSubmission(row, after, call))
    )
    const proofs: OutputEvidence['publications'][number]['outputs'] = []
    const results: NodeResult[] = Object.entries(outputs).flatMap(([port, values]) =>
      values.map((v, ordinal) => {
        const id = newId('res')
        const payloadHash = canonicalHash(v)
        const known = publication?.outputs.find(
          (proof) =>
            proof.port === port && proof.ordinal === ordinal && proof.payloadHash === payloadHash,
        )?.origin
        const generationOrigin =
          known ?? (mayCreate ? { ...original!, port, resultId: id } : undefined)
        if (mayCreate && generationOrigin)
          proofs.push({ port, ordinal, payloadHash, origin: generationOrigin })
        return {
          id,
          port,
          value: toResultValue(v),
          runId: a.id,
          at,
          ...(generationOrigin ? { generationOrigin: { ...generationOrigin } } : {}),
          ...(typeof v.outputGroup === 'string' && v.outputGroup
            ? { outputGroup: v.outputGroup }
            : {}),
        }
      }),
    )
    if (mayCreate && call && callIdentity && proofs.length) {
      frozen = {
        ...frozen,
        outputEvidence: {
          version: 1,
          publications: [
            ...(evidence?.publications ?? []),
            { callIdentity, call, outputs: proofs },
          ],
        },
      }
      // The original tuple must survive a crash before addResults or any later local alias remap.
      this.store.update(a.id, { frozen: JSON.stringify(frozen) })
    }
    // 运行结果写回的参数不计入缓存键，否则节点一跑完就“过期”
    const patchFor = () => {
      const now = doc.get(el.id)
      return def?.applyOutputs?.(
        resolveParams(def, now?.params, el.nodeVersion ?? def.version),
        outputs,
      )
    }
    const group = a.groupId ? this.store.group(a.groupId) : undefined
    const candidateOnly =
      el.nodeType === MOTION_TYPE ||
      (group && (JSON.parse(group.options) as StoredGroupOptions).candidateOnly) ||
      // 单节点重跑已有采用的节点：新结果只进候选，等用户确认再替换。
      // 明确批量运行的流水线照旧自动采用，动态合成的审看策略也不变。
      this.rerunHoldsCandidate(def, group, parseExpect(row?.expect))
    let held =
      (await this.heldReason(doc, a, el, frozen.inputHash, row?.created_at ?? 0, signal)) ??
      (candidateOnly ? 'candidate_only' : undefined)
    // 写结果前最后核对一次采用身份（这里没有 await）：复核期间用户刚采用过的话，
    // 这次结果只进候选。A→B→A 也会因为采用版本变了而算人工改过。
    // 常规媒体重跑本来就会停在候选，但「运行期间人工改过」是更具体的原因，
    // 要如实报告给恢复流程，不能被笼统的 candidate_only 盖掉。
    const now = doc.get(el.id)
    // 媒体复查与运行取消独立，复查期间取消也只能存候选；正常退出仍可收好已取回的结果。
    if (signal.aborted && signal.reason !== SHUTDOWN) {
      held = 'canceled'
    } else if (
      (!held || held === 'candidate_only') &&
      adoptionChanged(parseAdoption(row?.adoption), {
        result: now ? (currentResult(now)?.id ?? null) : null,
        revision: adoptionRevisionOf(doc, now),
      })
    ) {
      held = 'adopted_during_run'
    }
    const resultIds = results.map((r) => r.id)
    if (held === 'node_deleted') {
      // 节点没了：产物只留在执行记录里
      const assets = results.flatMap((r) => ('assetId' in r.value ? [r.value.assetId] : []))
      this.store.update(a.id, { cache_key: this.inputs.cacheFor(el, prepared).key() })
      return { state: 'stored', held, assets }
    }
    addResults(doc, el.id, results, { adopt: !held, canvasId: a.canvasId })
    appendDeliveryRecord(
      doc,
      el.id,
      results,
      frozen.params,
      frozen.inputs,
      (id) => this.host.assetInfo(a.ownerId, id),
      frozen.deliveryOrigins ?? {},
      outputs,
    )
    const patch = held ? undefined : patchFor()
    if (patch) setParams(doc, el.id, patch)
    const omit = patch ? Object.keys(patch) : []
    this.store.update(a.id, {
      cache_key: this.inputs.cacheFor(el, prepared).key(omit),
      cache_omit: omit.length ? JSON.stringify(omit) : null,
    })
    return held ? { state: 'stored', held, resultIds } : { state: 'adopted', resultIds }
  }

  /**
   * 晚返回的结果能不能成为当前结果：用户取消过、节点删了、节点有更新的运行、
   * 或输入在提交后改过，都只进候选历史，返回原因；可以采用时返回 undefined
   */
  private async heldReason(
    doc: PleinDoc,
    a: ActiveJob,
    el: CanvasElement,
    inputHash: string | undefined,
    createdAt: number,
    signal: AbortSignal,
  ): Promise<HeldReason | undefined> {
    if (a.held) return a.held
    if (signal.aborted && signal.reason !== SHUTDOWN) return 'canceled'
    const now = doc.get(el.id)
    if (!now) return 'node_deleted'
    if (this.store.newerJobs(a.canvasId, el.id, createdAt).length) return 'superseded'
    if (!inputHash) return undefined
    try {
      const expect = parseExpect(this.store.get(a.id)?.expect)
      const checkSignal = new AbortController().signal
      if (expect?.sequenceScope) {
        const problem = await this.sequenceMedia(a.ownerId, checkSignal).scopeProblem(
          doc,
          a.canvasId,
          expect.sequenceScope,
        )
        if (
          problem ||
          planChange(
            expect,
            { inputHash, planHash: this.planKey(now) },
            { doc, groupId: a.groupId, store: this.store },
          )
        )
          return 'input_changed'
      }
      const p = await this.inputs.prepare(doc, now, a.ownerId, checkSignal, a.canvasId)
      return this.inputs.cacheFor(now, p).key() === inputHash ? undefined : 'input_changed'
    } catch {
      return 'input_changed'
    }
  }
}

/** 限流、平台暂不可用、超时这类错误重试可能成功 */
function retryable(err: unknown) {
  return (err instanceof NodeRunError || err instanceof ProviderError) && err.retryable
}

export type { JobRow }

/** 存在 job_groups.options 里的设置：整组运行的选项，加上运行到此处 / 运行下游的范围 */
interface StoredGroupOptions extends GroupRunOptions {
  scope?: 'upstream' | 'downstream' | 'impact'
  /** 不看缓存、总是重新运行的节点 */
  rerun?: string[]
  /** 结果过期时先找按现在的输入生成过的候选，有就改用它（按影响运行） */
  candidates?: boolean
  /** 仅收候选，任务恢复及缓存命中也不替换当前采用结果。 */
  candidateOnly?: boolean
}

function groupState(g: GroupRow): GroupRunState {
  return {
    id: g.id,
    status: g.status,
    total: (JSON.parse(g.targets) as string[]).length,
    summary: g.summary ? JSON.parse(g.summary) : undefined,
  }
}

function parseInput(raw: string | null): PreparedInput | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as PreparedInput
  } catch {
    return undefined
  }
}

function jobInfo(j: JobRow): JobInfo {
  const input = parseInput(j.input)
  return {
    id: j.id,
    nodeId: j.node_id,
    nodeType: j.node_type,
    groupId: j.group_id ?? undefined,
    status: j.status,
    attempts: j.attempts,
    error: j.error ?? undefined,
    createdAt: j.created_at,
    startedAt: j.started_at ?? undefined,
    finishedAt: j.finished_at ?? undefined,
    ...(input ? { input } : {}),
    submissionHistory: (
      JSON.parse(j.call_history || '[]') as import('@plein/protocol').SubmissionAudit[]
    ).map((e) => ({
      id: e.id,
      at: e.at,
      callKey: e.callKey,
      kind: e.kind,
      ...(e.attemptId ? { attemptId: e.attemptId } : {}),
      ...(e.requestId ? { requestId: e.requestId } : {}),
      ...(e.logId ? { logId: e.logId } : {}),
      ...(e.httpStatus ? { httpStatus: e.httpStatus } : {}),
      ...(e.remoteId ? { remoteId: e.remoteId } : {}),
      ...(e.previousState ? { previousState: e.previousState } : {}),
      ...(e.previousAt !== undefined ? { previousAt: e.previousAt } : {}),
    })),
  }
}
