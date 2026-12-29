import { assertRunWritable, RunInputs, type Inspection, type Prepared } from './run-inputs'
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
  isRejectedResult,
  LEGACY_RESULTS_KEY,
  type NodeResult,
  type NodeRun,
  type PleinDoc,
  RESULTS_KEY,
  RESULTS_RECORDED_KEY,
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
  SubmissionAudit,
} from '@plein/protocol'
import { sleep } from '../plugins/limiter'
import { type PluginHost } from '../plugins/host'
import {
  type CallRecord,
  type CallReplay,
  canPoll,
  type ExternalSyncBinding,
  NodeRunError,
  SHUTDOWN,
  stageOf,
} from '../plugins/provider-protocol'
import { linkStore } from '../external-canvas/store'
import { localCard } from '../external-canvas/elements'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { fillModels, modelEntry } from './models'
import { mentionEdges } from './mentions'
import { executionEdges, runGraph, toResultValue } from './graph'

import {
  executionOrigin,
  firstVideoPublication,
  newSubmission,
  outputCall,
  outputEvidence,
  type OutputEvidence,
  parseFrozen,
} from './frozen'
import { adoptionChanged, adoptionRevisionOf, adoptionSnapshot, parseAdoption } from './adoption'
import { decodeSyncCredential, includesSnapshot } from '../sync/snapshot'
import { SequenceMediaChecks } from './sequence-media'
import {
  type BatchItemRow,
  type DecisionRow,
  type GroupRow,
  type JobRow,
  type JobStatus,
  JobStore,
} from './store'
import {
  type BatchHost,
  batchItem,
  budgetChange,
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

function externalLocalFields(el: CanvasElement, model: unknown) {
  const provider = typeof model === 'string' && parseModelRef(model)?.provider
  if (provider !== 'plein/jimeng-canvas' && provider !== 'plein/jimeng-novel') return
  const card = localCard(el)
  return card && { title: el.name ?? '', text: card.text }
}

function needsRecovery(recovery: JobInfo['recovery']) {
  return (
    !!recovery &&
    !recovery.dismissed &&
    ['submit_unknown', 'remote_pending', 'fetch_failed'].includes(recovery.state)
  )
}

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

/** 复核实际输入期间的文档变化。位置和进度高频变化，不会改变模型输入。 */
const LAYOUT_OR_PROGRESS = new Set(['x', 'y', 'w', 'h', 'rotation', 'z', 'locked', 'run'])
const RESULT_FIELDS = new Set([RESULTS_KEY, LEGACY_RESULTS_KEY, RESULTS_RECORDED_KEY, 'adopted'])
function watchInputEdits(
  doc: PleinDoc,
  resultReads: ReadonlySet<string> | undefined,
  changed: () => void,
) {
  const observeElements = (events: Array<Y.YEvent<Y.AbstractType<unknown>>>) => {
    for (const event of events) {
      const [id, nested] = event.path
      // 同批并行出图时，其他镜头写入的结果不会改变本次已读输入。尚未读取的
      // 上游在读取时就能看到新结果。人工修改、增删元素、改线仍然触发完整复核。
      const unrelatedResult =
        event.transaction.origin === SYSTEM_ORIGIN &&
        typeof id === 'string' &&
        resultReads &&
        !resultReads.has(id)
      if (event.path.length === 1) {
        for (const key of event.changes.keys.keys()) {
          if (LAYOUT_OR_PROGRESS.has(key) || (unrelatedResult && RESULT_FIELDS.has(key))) continue
          return changed()
        }
      } else if (!(unrelatedResult && nested === RESULTS_KEY)) return changed()
    }
  }
  doc.elementMaps.observeDeep(observeElements)
  doc.edgeMap.observe(changed)
  return () => {
    doc.elementMaps.unobserveDeep(observeElements)
    doc.edgeMap.unobserve(changed)
  }
}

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
    const def = el?.nodeType
      ? this.host.registry.nodeForRun(el.nodeType, el.nodeVersion)?.def
      : undefined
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
      assertRunWritable(doc)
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
      if (needsRecovery(recovery))
        throw new NodeRunError('recovery_required', '原任务尚待核查或取回，请先恢复或标记已处理')
      const id = newId('run')
      // 常规媒体重跑一个已经有采用结果的节点：受理时就定下「只进候选」并随任务持久化。
      // 取回、挂回、重新提交和重启都据此执行，不看返回时的当前采用。
      const candidateOnly =
        !groupId &&
        MEDIA_GENERATE_CAPABILITIES.has(
          this.host.registry.nodeForRun(el.nodeType, el.nodeVersion)?.def?.capability ?? '',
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
   * 返回新的实际输入（changed）让界面展示差异。旧入口未带 expect 时也要锁定受理时的模型输入。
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
    let approved: JobExpect | undefined
    const lockInput =
      expect ||
      this.rooms.withDoc(canvasId, (doc) => {
        const el = doc.get(nodeId)
        const type = el?.nodeType
        // AI 拉片有专门的明确确认要求，不能代为批准。
        return (
          type &&
          !isAiAnalysisType(type) &&
          !!this.host.registry.nodeForRun(type, el.nodeVersion)?.def.capability
        )
      })
    if (lockInput) {
      const now = await this.preview(canvasId, nodeId, ownerId)
      if (expect && now.inputHash !== expect) return { changed: now }
      // 旧客户端允许未准备好的输入进队并记下失败。若排队期间变得可执行，仍需重新确认。
      approved = now.inputHash ? { inputHash: now.inputHash } : { unprepared: true }
    }
    return {
      runId: this.start(canvasId, nodeId, ownerId, undefined, approved, retryOf),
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
    const candidates = (el.results ?? []).filter(
      (r) => r.port === cur.port && r.id !== cur.id && !isRejectedResult(el, r.id),
    )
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

  /** 上游结果可变，已确定的模型与实际音色（含角色和平台默认音色）不能随之更换。 */
  planKey(el: CanvasElement, input: PreparedInput): string {
    const def = el.nodeType
      ? this.host.registry.nodeForRun(el.nodeType, el.nodeVersion)?.def
      : undefined
    const params = input.voice ? { ...el.params, voice: input.voice } : el.params
    return this.inputs.cacheFor(el, { def, params, inputs: {} }).key()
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
      if (a.started) {
        // 任务可能仍在等待平台返回。先保存停止意图，防止此时退出会重启该作业。
        const row = this.store.get(a.id)
        if (row?.status === 'running' && !a.ctrl.signal.aborted)
          this.store.update(a.id, {
            recovery: JSON.stringify({ ...parseRecovery(row.recovery), cancelRequested: true }),
          })
        a.ctrl.abort(USER_CANCEL)
      } else {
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
    const def = this.host.registry.nodeForRun(el.nodeType, el.nodeVersion)?.def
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

  executionGraph(doc: PleinDoc) {
    return runGraph(doc, this.host)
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
      assertRunWritable(doc)
      if (doc.get(nodeId)?.kind !== 'node') throw new NodeRunError('not_found', '节点不存在')
      const graph = this.executionGraph(doc)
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

  /** 确认单与调度使用同一份目标范围。只准备实际使用的 @ 卡片素材，不带入剧本等其他上游。 */
  previewBatchTargets(doc: PleinDoc, nodeIds: string[]): string[] {
    const picked = new Set(nodeIds.filter((id) => this.isJobNode(doc.get(id))))
    const mentioned = new FlowGraph(mentionEdges(doc, this.host))
    const edges = new FlowGraph(executionEdges(doc))
    const before = new Set<string>()
    for (const id of picked)
      for (const card of mentioned.upstream(id))
        for (const up of edges.ancestors(card))
          if (!picked.has(up) && this.isJobNode(doc.get(up))) before.add(up)
    return [...before, ...picked]
  }

  /** 指定节点总是重跑，额外准备项已有有效结果时沿用。 */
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
      assertRunWritable(doc)
      return this.previewBatchTargets(doc, nodeIds)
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
    const adoptions = this.rooms.withDoc(canvasId, (doc) => {
      assertRunWritable(doc)
      return new Map(
        items.map((item) => {
          const el = doc.get(item.nodeId)
          return [
            item.nodeId,
            adoptionSnapshot(doc, el, el ? (currentResult(el)?.id ?? null) : null) ?? null,
          ] as const
        }),
      )
    })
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
    const targets = this.rooms.withDoc(canvasId, (doc) => {
      assertRunWritable(doc)
      return [...new Set(options.nodes)].filter((id) => this.isJobNode(doc.get(id)))
    })
    if (options.expect) {
      const reviewed = new Set(options.expect.map((e) => e.nodeId))
      if (
        reviewed.size !== options.expect.length ||
        targets.length !== reviewed.size ||
        targets.some((id) => !reviewed.has(id)) ||
        options.nodes.some((id) => !reviewed.has(id))
      )
        throw reviewError('选择的节点与确认时不同')
    }
    if (targets.length === 0) throw new NodeRunError('invalid_input', '没有需要运行的节点')
    const id = newId('grp')
    const stored: StoredGroupOptions = {
      video: true,
      force: options.force,
      scope: 'impact',
      expect: options.expect,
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
      if (!staleRoots.length) return { stale, upstream: [], kept: [] }
      const graph = this.executionGraph(doc)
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
      if (!stale.length && !upstream.length) return { stale, upstream, kept }
      const decisions = this.store.activeDecisions(canvasId)
      for (const id of [...stale, ...upstream]) {
        const el = doc.get(id)
        if (el && (await this.isKept(canvasId, doc, el, ownerId, signal, undefined, decisions)))
          kept.push(id)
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
      assertRunWritable(doc)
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

  /** 任务面板可额外显示窗口外仍在处理或阻止提交的任务。按数量读取历史的调用仍严格遵守 limit。 */
  list(canvasId: string, limit = 100, options: { includePending?: boolean } = {}): JobList {
    const rows = this.store.recent(canvasId, limit)
    const last = rows.at(-1)
    const recent = new Set(rows.map((row) => row.id))
    if (options.includePending && last && rows.length === limit) {
      for (const row of this.store.olderRecoveryCandidates(canvasId, last.created_at))
        if (!recent.has(row.id)) rows.push(row)
    }
    const jobs = this.jobViews(canvasId, rows).filter(
      (job) =>
        recent.has(job.id) ||
        job.status === 'queued' ||
        job.status === 'running' ||
        needsRecovery(job.recovery),
    )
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
    return { jobs: this.jobViews(canvasId, rows) }
  }

  private jobViews(canvasId: string, rows: JobRow[]): JobInfo[] {
    if (!rows.length) return []
    return (
      this.rooms.withDocView(canvasId, (doc) => rows.map((row) => this.jobInfo(row, doc)), null) ??
      rows.map((row) => this.jobInfo(row))
    )
  }

  jobDetail(row: JobRow): JobInfo {
    return this.jobViews(row.canvas_id, [row])[0]!
  }

  ownedJob(canvasId: string, jobId: string, ownerId: string): JobRow | undefined {
    const row = this.store.get(jobId)
    return row?.owner_id === ownerId && row.canvas_id === canvasId ? row : undefined
  }

  /** 任务面板里的一条：执行记录加上恢复状态 */
  jobInfo(row: JobRow, doc?: PleinDoc): JobInfo {
    const info = jobInfo(row)
    const model = info.input?.model?.ref
    const capability = info.input?.capability
    const provider = this.abilityOf(model, capability)
    return {
      ...info,
      ...describeRecovery(row, {
        doc,
        provider,
        multipleVideos: row.node_type === 'plein/video' && Number(info.input?.params?.count) > 1,
        providerFor: (call) =>
          (!call.model || call.model === model) &&
          (!call.capability || call.capability === capability)
            ? provider
            : this.abilityOf(call.model ?? model, call.capability ?? capability),
      }),
    }
  }

  /** 人工恢复只允许按任务 ID 或幂等键查询，不会用幂等提交代替核查。 */
  private abilityOf(ref: string | undefined, capability?: string): ProviderAbility | undefined {
    const parsed = ref ? parseModelRef(ref) : undefined
    const providerId = parsed?.provider
    const def = providerId ? this.host.registry.providers.get(providerId)?.def : undefined
    if (!providerId || !def) return undefined
    const model = def.models.find((m) => m.id === parsed?.model)
    return {
      title: def.title,
      poll: !!model && canPoll(def, model, capability),
      verify: !!def.lookup,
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
    const view = this.rooms.withDoc(canvasId, (doc) => {
      if (opt.action !== 'dismiss') assertRunWritable(doc)
      return this.jobInfo(row, doc)
    })
    const stored = parseRecovery(row.recovery)
    const calls = JSON.parse(row.calls || '{}') as Record<string, CallRecord>
    const unresolved = Object.keys(calls).filter(
      (k) => calls[k]!.state !== 'done' && !calls[k]!.dismissed,
    )
    const items = view.recovery?.calls
    const selected = opt.callKey
      ? items?.find((item) => item.callKey === opt.callKey)
      : items?.find((item) =>
          opt.action === 'refetch' ? item.refetchable : item.state === 'submit_unknown',
        )
    const key = opt.callKey ?? selected?.callKey ?? items?.[0]?.callKey ?? unresolved[0]
    if (opt.callKey && (!unresolved.includes(opt.callKey) || (items && !selected)))
      throw new NodeRunError('invalid_input', '该项已经处理或调用记录已变化，请刷新任务')
    const rec = selected ?? view.recovery
    if (opt.action === 'dismiss') {
      const keys = opt.callKey ? [opt.callKey] : unresolved
      this.store.manualRecovery(jobId, 'dismiss', keys, {
        recovery: JSON.stringify({ ...stored, dismissed: keys.length === unresolved.length }),
      })
      return this.jobDetail(this.store.get(jobId)!)
    }
    if (this.isRunning(canvasId, row.node_id))
      throw new NodeRunError('busy', '节点正在运行，等它结束后再处理')
    if (!key || rec?.dismissed)
      throw new NodeRunError('invalid_input', '找不到需要恢复的原调用，请核对平台记录')
    const original = calls[key]!
    const submitted = new Set(
      view.submissionHistory?.filter((e) => e.kind === 'submit_started').map((e) => e.callKey),
    )
    // 重提才建立新的采用基线和候选策略。与清除调用、写入重提记录一同持久化，
    // 避免重启沿用旧的自动采用权限。重新获取和挂回仍沿用原受理时的凭据。
    const accepted =
      opt.action === 'resubmit'
        ? this.rooms.withDoc(canvasId, (doc) => {
            const node = doc.get(row.node_id)
            if (!node || node.nodeType !== row.node_type)
              throw new NodeRunError('invalid_input', '原节点已删除或类型已改变，无法重新提交')
            const candidateOnly =
              !row.group_id &&
              MEDIA_GENERATE_CAPABILITIES.has(
                this.host.registry.nodeForRun(node.nodeType, node.nodeVersion)?.def?.capability ??
                  '',
              ) &&
              currentResult(node) !== undefined
            const { candidateOnly: _previous, ...rest } = parseExpect(row.expect) ?? {}
            const expect: JobExpect = candidateOnly ? { ...rest, candidateOnly: true } : rest
            return {
              adoption: adoptionSnapshot(doc, node, currentResult(node)?.id ?? null),
              expect: Object.keys(expect).length ? JSON.stringify(expect) : null,
            }
          })
        : undefined
    const video = row.node_type === 'plein/video'
    const single =
      Object.keys(calls).length === 1 &&
      submitted.size <= 1 &&
      (!video || Number(parseFrozen(row.frozen)?.params?.count ?? 1) === 1)
    const replay: CallReplay = {
      key,
      action: opt.action,
      ...(single ? { single: true } : {}),
      ...(video ? { video: true } : {}),
    }
    const queued = {
      ...accepted,
      status: 'queued' as const,
      error: null,
      finished_at: null,
      recovery: JSON.stringify({
        replay,
        canceledBy: stored.canceledBy,
        // 人工重提只为指定调用开放一次新的提交，replay 仍排除其余条目。
        ...(video && opt.action === 'resubmit' ? { videoSubmissions: [] } : {}),
      }),
    }
    if (opt.action === 'refetch') {
      if (!rec?.refetchable)
        throw new NodeRunError('invalid_input', rec?.note ?? '这个任务没有可以重新获取的结果')
      this.store.update(jobId, queued)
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
      if (
        !credentialResubmit &&
        (rec?.state !== 'submit_unknown' ||
          (original.state !== 'unknown' && original.state !== 'submitting'))
      )
        throw new NodeRunError('invalid_input', '这个任务的提交状态不是未知')
      if (opt.action === 'attach') {
        if (!rec.attachable || !row.frozen)
          throw new NodeRunError('invalid_input', '这个平台不支持按任务 ID 查询，无法接着取结果')
        if (
          Object.values(calls).some((call) => 'remoteId' in call && call.remoteId === opt.remoteId)
        )
          throw new NodeRunError('invalid_input', '该平台任务 ID 已关联到本次作业的其他调用')
      }
      if (opt.action === 'resubmit' && !parseFrozen(row.frozen)?.inputs)
        throw new NodeRunError('invalid_input', '原任务没有完整的冻结输入，不能按当前草稿重新提交')
      this.store.manualRecovery(
        jobId,
        opt.action,
        [key],
        queued,
        opt.action === 'attach' ? opt.remoteId : undefined,
      )
    }
    this.resume(row, stored)
    return this.jobDetail(this.store.get(jobId)!)
  }

  /** 按调用记录重新执行一个已结束的任务（不新建任务，结果和费用都记在原任务上） */
  private resume(row: JobRow, stored: StoredRecovery) {
    const canceled = stored.canceledBy === 'user' || row.status === 'canceled'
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
    if (g.status === 'running') this.store.requestGroupCancel(g)
    this.groups.get(id)?.ctrl.abort()
    for (const a of [...this.byId.values()]) {
      if (a.groupId === id) this.cancel(a.canvasId, a.nodeId)
    }
    return true
  }

  /** 共享另一个批次或单节点任务时，只取消等待，不停止它所属的作业。 */
  private async waitShared(id: string, signal: AbortSignal): Promise<JobStatus> {
    let cancel!: () => void
    const canceled = new Promise<JobStatus>((resolve) => {
      cancel = () => resolve('canceled')
      signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([this.wait(id), canceled])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  /** 等待中的其他作业可能尚未冻结输入，结束时还要用最终冻结值和采用结果复核一次。 */
  private async sharedInputHash(
    doc: PleinDoc,
    group: GroupRow,
    item: BatchItemRow,
    el: CanvasElement,
    job: JobRow,
    signal: AbortSignal,
  ) {
    const other = job.group_id && this.store.group(job.group_id)
    const approval = parseAdoption(item.adoption)
    if (
      job.canvas_id !== group.canvas_id ||
      job.node_id !== el.id ||
      job.node_type !== el.nodeType ||
      parseExpect(job.expect)?.candidateOnly ||
      (other && (JSON.parse(other.options) as StoredGroupOptions).candidateOnly) ||
      (approval &&
        adoptionChanged(parseAdoption(job.adoption), {
          result: approval.result,
          revision: approval.revision,
        }))
    )
      return undefined
    const { input } = await this.inspect(doc, el, group.owner_id, signal, group.canvas_id)
    const frozen = parseFrozen(job.frozen)
    if (
      input.status !== 'ready' ||
      !input.inputHash ||
      (frozen && frozen.inputHash !== input.inputHash) ||
      planChange(
        expectOf(item),
        { inputHash: input.inputHash, planHash: this.planKey(el, input) },
        { doc, groupId: group.id, store: this.store },
      )
    )
      return undefined
    return input.inputHash
  }

  private async orchestrate(g: GroupRow, recovering = false) {
    const ctrl = new AbortController()
    this.groups.set(g.id, { ctrl, canvasId: g.canvas_id })
    const options = JSON.parse(g.options) as StoredGroupOptions
    if (options.cancelRequested) ctrl.abort()
    const rerun = new Set(options.rerun ?? [])
    const lease = this.rooms.acquire(g.canvas_id)
    const doc = createDoc(lease.room.doc, { origin: SYSTEM_ORIGIN })
    try {
      const existing = this.store.batchItems(g.id)
      const resumedJobs = recovering ? this.store.groupJobIds(g.id) : undefined
      const targets = JSON.parse(g.targets) as string[]
      const graph = this.executionGraph(doc)
      // 批次快照：启动时（重启后继续时已经有了）定下每个目标的阶段、批准的输入和待解析依赖
      if (!existing.length) {
        try {
          const decisions =
            options.scope === 'impact' ? undefined : this.store.activeDecisions(g.canvas_id)
          await snapshotBatch(
            this,
            g,
            doc,
            targets,
            graph,
            {
              force: options.force,
              expect: options.expect,
              rerun,
              // 用户确认保留的结果也按沿用记（按影响运行时除外）
              kept:
                options.scope === 'impact'
                  ? undefined
                  : (el, inspection) =>
                      this.isKept(
                        g.canvas_id,
                        doc,
                        el,
                        g.owner_id,
                        ctrl.signal,
                        inspection,
                        decisions,
                      ),
            },
            ctrl.signal,
          )
        } catch (error) {
          // 没有批准输入就不能继续提交；关闭或删除时由既有恢复/清理流程接管。
          if (this.closed || !this.store.group(g.id)) return
          const canceled = ctrl.signal.aborted
          const review =
            !canceled && error instanceof NodeRunError && error.code === 'input_changed'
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
              failed: canceled || review ? 0 : targets.length,
              ...(review ? { review: targets.length } : {}),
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
      const ensureActive = () => {
        ctrl.signal.throwIfAborted()
        assertRunWritable(doc)
      }
      const executeStep = async (nodeId: string): Promise<StepOutcome> => {
        if (ctrl.signal.aborted) return 'canceled'
        const item = this.store.batchItem(g.id, nodeId)
        const el = doc.get(nodeId)
        const requireReview = (reason: string, resultId?: string): StepOutcome => {
          this.store.updateBatchItem(g.id, nodeId, {
            outcome: 'review',
            reason,
            ...(resultId ? { result_id: resultId } : {}),
          })
          return 'failed'
        }
        const motionReview = '动态合成候选尚未采用，请审看并采用后再运行下游'
        // 已落定的批次项是历史事实，即使同一节点后来有新作业也不能再次发起。
        if (item && item.outcome !== 'pending' && item.outcome !== 'running') {
          if (item.outcome === 'succeeded' || item.outcome === 'cached') {
            if (
              el?.nodeType === MOTION_TYPE &&
              item.result_id &&
              currentResult(el)?.id !== item.result_id
            )
              return requireReview(motionReview, item.result_id)
            return item.outcome
          }
          return item.outcome === 'canceled' ? 'canceled' : 'failed'
        }
        if (!el || !item) {
          this.store.updateBatchItem(g.id, nodeId, {
            outcome: 'failed',
            reason: el ? '缺少批次批准记录' : '节点已删除',
          })
          return 'failed'
        }
        // 作业已结束、明细尚未落盘时重启，仍按原作业结案。
        const activeId = () => this.active.get(this.key(g.canvas_id, nodeId))?.id
        let jobId = item.job_id ?? resumedJobs?.get(nodeId) ?? activeId()
        if (!jobId) {
          ensureActive()
          const reuse = !options.force && !rerun.has(nodeId)
          // 先按同一份实际输入复核，再决定是否沿用。即使尚未创建任务也不能擅自换用其他候选。
          const approved = options.expect ? expectOf(item) : undefined
          if (options.expect && !approved?.budget) {
            this.store.updateBatchItem(g.id, nodeId, {
              outcome: 'review',
              reason: '批次缺少已确认的输入和报价，请重新检查',
            })
            return 'failed'
          }
          const inspected = approved
            ? await this.inspect(doc, el, g.owner_id, ctrl.signal, g.canvas_id)
            : undefined
          ensureActive()
          const current = inspected ? doc.get(nodeId) : el
          if (approved && inspected) {
            const reason = !current
              ? '节点已删除'
              : (planChange(
                  approved,
                  {
                    inputHash: inspected.input.inputHash,
                    planHash: this.planKey(current, inspected.input),
                  },
                  { doc, groupId: g.id, store: this.store },
                ) ?? budgetChange(this, current, inspected, approved, false, doc))
            if (reason) {
              this.store.updateBatchItem(g.id, nodeId, { outcome: 'review', reason })
              return 'failed'
            }
          }
          const fresh =
            reuse &&
            (inspected
              ? this.resultMatches(current!, inspected)
              : await this.isFresh(doc, el, g.owner_id, ctrl.signal))
          ensureActive()
          // 用户确认保留的过期结果：整组运行不花钱重跑；在「查看影响」里勾选了才重做
          const kept =
            !fresh &&
            reuse &&
            options.scope !== 'impact' &&
            (await this.isKept(g.canvas_id, doc, el, g.owner_id, ctrl.signal))
          ensureActive()
          if (fresh || kept) {
            const latest = doc.get(nodeId)
            if (!latest || currentResult(latest)?.id !== currentResult(el)?.id)
              return requireReview('缓存检查期间采用结果已变化，请重新检查')
            settle(nodeId, 'cached', currentResult(el)?.id)
            return 'cached'
          }
          if (options.candidates && reuse) {
            const now =
              inspected ?? (await this.inspect(doc, el, g.owner_id, ctrl.signal, g.canvas_id))
            ensureActive()
            const hit = this.cachedCandidate(current!, now)
            if (hit) {
              if (el.nodeType === MOTION_TYPE) return requireReview(motionReview, hit)
              // 缓存候选不能顶替批次批准后的人工选择，也不能作为下游提交的依据。
              if (this.adoptionOverridden(doc, nodeId, item))
                return requireReview('缓存候选与当前采用不一致，请审看后再决定是否采用')
              const current = doc.get(nodeId)
              if (!current?.results?.some((r) => r.id === hit) || isRejectedResult(current, hit))
                return requireReview('缓存候选已被移除或判为不通过，请重新检查')
              ensureActive()
              if (!options.candidateOnly) adoptResult(doc, nodeId, hit)
              settle(nodeId, 'cached', hit)
              return 'cached'
            }
          }
          // 检查期间另一组可能已启动相同的定妆图；只有批准输入和采用策略一致时才共享。
          ensureActive()
          jobId =
            activeId() ??
            this.start(
              g.canvas_id,
              nodeId,
              g.owner_id,
              g.id,
              approved ?? expectOf(item),
              undefined,
              item.adoption ?? undefined,
            )
        }
        this.store.updateBatchItem(g.id, nodeId, { job_id: jobId, outcome: 'running' })
        const linked = this.store.get(jobId)
        const shared = linked && linked.group_id !== g.id
        let sharedHash: string | undefined
        if (shared) {
          sharedHash = options.candidateOnly
            ? undefined
            : await this.sharedInputHash(doc, g, item, el, linked, ctrl.signal)
          ensureActive()
          if (!sharedHash)
            return requireReview('节点已有其他运行，输入或采用策略与本批次不一致，请重新检查')
        }
        const status = shared ? await this.waitShared(jobId, ctrl.signal) : await this.wait(jobId)
        if (this.closed || (shared && ctrl.signal.aborted)) return 'canceled'
        const job = this.store.get(jobId)
        const outcome = outcomeOf(job)
        const now = doc.get(nodeId)
        const adopted = now && currentResult(now)
        if (status === 'succeeded') {
          if (now?.nodeType === MOTION_TYPE && adopted?.runId !== jobId)
            return requireReview(motionReview, parseRecovery(job?.recovery).resultIds?.[0])
          if (
            shared &&
            (parseFrozen(job?.frozen)?.inputHash !== sharedHash || adopted?.runId !== jobId)
          )
            return requireReview('共享任务的实际输入已变化或结果尚未采用，请重新检查')
        }
        const resultId =
          adopted?.runId === jobId ? adopted.id : parseRecovery(job?.recovery).resultIds?.[0]
        settle(nodeId, outcome, outcome === 'succeeded' ? resultId : undefined)
        return status === 'succeeded' || status === 'canceled' ? status : 'failed'
      }
      const step = async (nodeId: string): Promise<StepOutcome> => {
        try {
          return await executeStep(nodeId)
        } catch (err) {
          if (this.closed || ctrl.signal.aborted) return 'canceled'
          // 入队前抛出的错误没有子作业负责结案，明细和汇总仍需同步。
          const previous =
            err instanceof NodeRunError && err.code === 'recovery_required'
              ? this.store.latestForNodes(g.canvas_id, [nodeId])[0]
              : undefined
          this.store.updateBatchItem(g.id, nodeId, {
            outcome: 'failed',
            reason: err instanceof Error ? err.message : '节点运行失败',
            ...(previous ? { job_id: previous.id } : {}),
          })
          return 'failed'
        }
      }
      // @ 引用带来的依赖是软的：参考图出不来（比如被平台审核拦下）时，镜头保留引用名称照常出，不追加文字设定
      const deps = graph.dependencies(targets)
      const hard = new FlowGraph(executionEdges(doc)).dependencies(targets)
      const soft = new Map(
        [...deps].map(([id, ups]) => [id, new Set([...ups].filter((u) => !hard.get(id)?.has(u)))]),
      )
      // 重启后连线可能已变化。已经结束的目标不再等待新上游，但原来的失败仍须阻断下游。
      for (const item of existing) {
        if (item.outcome === 'pending' || item.outcome === 'running') continue
        hard.get(item.node_id)?.clear()
        soft.get(item.node_id)?.clear()
      }
      const r = await runDag(hard, step, { signal: ctrl.signal, soft })
      if (this.closed) return
      const status = ctrl.signal.aborted ? 'canceled' : 'done'
      const summary: GroupRunSummary = {
        succeeded: 0,
        cached: 0,
        failed: 0,
        canceled: 0,
        skipped: 0,
      }
      const canceled = new Set(r.canceled)
      const skipped = new Set(r.skipped)
      // 只补未结案项；以持久明细汇总，避免缺失、覆盖或重复计数。
      for (const item of this.store.batchItems(g.id)) {
        let outcome = item.outcome as BatchItem['outcome']
        if (outcome === 'pending' || outcome === 'running') {
          const id = item.node_id
          outcome =
            canceled.has(id) || (ctrl.signal.aborted && item.job_id)
              ? 'canceled'
              : skipped.has(id)
                ? 'skipped'
                : 'failed'
          this.store.updateBatchItem(g.id, id, {
            outcome,
            reason:
              outcome === 'canceled'
                ? '批次已取消'
                : outcome === 'skipped'
                  ? '上游失败或取消，没有运行'
                  : '节点运行未完成，请重新检查',
          })
        }
        if (outcome === 'review') summary.review = (summary.review ?? 0) + 1
        else summary[outcome]++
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
  async isKept(
    canvasId: string,
    doc: PleinDoc,
    el: CanvasElement,
    ownerId: string,
    signal: AbortSignal,
    inspection?: Inspection,
    decisions?: ReadonlyMap<string, DecisionRow>,
  ) {
    const d = decisions ? decisions.get(el.id) : this.store.activeDecision(canvasId, el.id)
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
    const groups = this.store.activeGroups()
    const stopped = new Set(
      groups
        .filter((g) => (JSON.parse(g.options) as StoredGroupOptions).cancelRequested)
        .map((g) => g.id),
    )
    for (const row of this.store.active()) {
      // 用户取消过、又去取回结果的任务：照旧只进候选，不动节点上更新的运行状态
      const recovery = parseRecovery(row.recovery)
      const canceled = recovery.canceledBy === 'user'
      const stopping = recovery.cancelRequested || (row.group_id && stopped.has(row.group_id))
      const ok = this.rooms.withDoc(
        row.canvas_id,
        (doc) => {
          const el = doc.get(row.node_id)
          if (el?.kind !== 'node') return false
          if (stopping) {
            if (el.run?.id === row.id)
              writeRun(doc, row.node_id, { ...el.run, status: 'canceled', at: Date.now() })
            return false
          }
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
            recoveryAfter('canceled', undefined, parseCalls(row.calls), {
              canceledBy: canceled || stopping ? 'user' : 'system',
            }),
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
    for (const g of groups) void this.orchestrate(g, true)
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
    // 用户取消过的任务即使中途取回失败，下一次取回也只能存为候选。
    const recovery = recoveryAfter(
      status,
      err,
      parseCalls(this.store.get(a.id)?.calls),
      a.held === 'canceled' ? { ...extra, canceledBy: 'user' } : extra,
    )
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
      assertRunWritable(doc)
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
    assertRunWritable(doc)
    const el = doc.get(a.nodeId)
    if (!el?.nodeType) throw new NodeRunError('not_found', '节点不存在')
    const row = this.store.get(a.id)
    let frozen = parseFrozen(row?.frozen)
    const initialDef = this.host.registry.nodeForRun(
      el.nodeType,
      frozen?.nodeVersion ?? el.nodeVersion,
    )?.def
    if (el.nodeType === SEQUENCE_TYPE && !frozen && (row?.attempts ?? 0) > 1)
      throw reviewError('旧序列任务缺少冻结输入，不能从当前序列猜测原版本')
    // Local job executors have no provider journal; their frozen inputs still define recovery.
    // 动态合成也是本地 job，它的冻结输入同样决定恢复时用的是哪一版参数。
    const frozenLocalJob = initialDef?.execution === 'job' && !initialDef.capability
    // 人工重提会清掉选中的调用记录，输入、模型和调用数仍以原提交为准。
    const recovery = parseRecovery(row?.recovery)
    const replay = recovery.replay
    const history = JSON.parse(row?.call_history || '[]') as SubmissionAudit[]
    const resubmit =
      replay?.action === 'resubmit' || history.some((event) => event.kind === 'manual_resubmit')
    // 视频执行器每次都会按数量重新枚举所有条目。明确拒绝或远端失败后，可能已经没有活动调用。
    const video = row?.node_type === 'plein/video'
    const submitted =
      resubmit ||
      parseCalls(row?.calls).length > 0 ||
      // 仅因限流还没发出任何一条时，重试前照常复核原计划和价格。
      (video &&
        (recovery.videoSubmissions
          ? recovery.videoSubmissions.length > 0
          : !!frozen || history.length > 0))
    if (submitted && (!frozen?.inputs || el.nodeType !== row?.node_type))
      throw reviewError('原任务没有可用的冻结输入或节点类型已改变')
    if (!frozen || (!submitted && !frozenLocalJob)) {
      const prepared = await this.inputs.prepare(doc, el, a.ownerId, signal, a.canvasId)
      signal.throwIfAborted()
      assertRunWritable(doc)
      const { def } = prepared
      // 实际输入随任务存下来：降级、舍弃的参考图和所用模型以后查得到
      const input = this.inputs.summarize(el, prepared)
      this.store.update(a.id, { input: JSON.stringify(input) })
      // 付费节点：实际输入相对批准的计划变了（排队期间改过、批次里上游换了来源）就不提交
      let expect = parseExpect(row?.expect)
      // 升级前已排队的阻断项可能只有本节点的 planHash，按原批次快照补回缺失的约束。
      if (a.groupId && !expect?.inputHash && !expect?.deps?.length && !expect?.unprepared) {
        const item = this.store.batchItem(a.groupId, a.nodeId)
        if (item?.stage === 'blocked' && expectOf(item).unprepared)
          expect = { ...expect, unprepared: true }
      }
      if (expect && def?.capability) {
        const reason = planChange(
          expect,
          { inputHash: input.inputHash, planHash: this.planKey(el, input) },
          { doc, groupId: a.groupId, store: this.store },
        )
        if (reason) throw reviewError(reason)
        if (expect.budget) {
          const latest = doc.get(a.nodeId)
          if (!latest) throw reviewError('节点已删除')
          const changed = budgetChange(
            this,
            latest,
            {
              input,
              inputs: prepared.inputs,
              params: prepared.params ?? {},
              matches: (job) => this.inputs.keyMatches(el, prepared, job),
            },
            expect,
            true,
            doc,
          )
          if (changed) throw reviewError(changed)
        }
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
            { inputHash: input.inputHash, planHash: this.planKey(doc.get(a.nodeId)!, input) },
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
        : !frozen && row?.attempts === 1 && !parseCalls(row.calls).length && !history.length
          ? { canvasId: a.canvasId, nodeId: a.nodeId, runId: a.id }
          : undefined
      frozen = {
        nodeVersion: el.nodeVersion ?? def?.version,
        externalLocal: externalLocalFields(el, prepared.params?.model),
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
      if (video) recovery.videoSubmissions = []
      this.store.update(a.id, {
        frozen: JSON.stringify(frozen),
        ...(video ? { recovery: JSON.stringify(recovery) } : {}),
      })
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
    const version = provenVersion ?? el.nodeVersion ?? initialDef?.version ?? 1
    const def = this.host.registry.nodeForRun(el.nodeType, version)?.def
    const prepared: Prepared = { def, params: frozen.params, inputs: frozen.inputs }
    const generatedLocal = frozen.externalLocal
    // 运行中的状态：进度、执行器提示和调用平台的阶段合在一起写回文档
    const live: Omit<NodeRun, 'at'> = { ...base }
    let lastProgress = 0
    signal.throwIfAborted()
    assertRunWritable(doc)
    const journal = this.store.journal(a.id, a.ownerId)
    journal.replay = replay
    if (video) {
      const issued = recovery.videoSubmissions
      const count = Number(frozen.params?.count ?? 1)
      // 每条视频使用同一输入哈希和不同序号。历史记录可能不完整，旧任务缺少独立提交清单时
      // 只续查已知回执，不凭缺失的记录猜测平台尚未收到。执行器变更也不能另生成一批视频。
      journal.canSubmitVideo = (key) => {
        if (!issued) return false
        const prefix = key.slice(0, key.lastIndexOf('#') + 1)
        const slot = Number(key.slice(prefix.length))
        if (!Number.isSafeInteger(slot) || slot < 0 || slot >= count) return false
        return issued.every((previous) => previous !== key && previous.startsWith(prefix))
      }
    }
    const outputs = await this.host.runNode({
      type: el.nodeType,
      version,
      params: prepared.params,
      inputs: prepared.inputs,
      ownerId: a.ownerId,
      signal,
      journal,
      execution: { canvasId: a.canvasId, nodeId: a.nodeId, runId: a.id },
      onExternalSync: (binding: ExternalSyncBinding) => {
        linkStore(this.db, a.canvasId).save({
          canvasId: a.canvasId,
          provider: binding.provider,
          target: binding.target,
          localId: a.nodeId,
          remoteId: binding.remoteId,
          operationId: binding.operationId,
          baseline: {
            title: binding.title,
            text: binding.text,
            generatedLocal: generatedLocal ?? externalLocalFields(el, prepared.params?.model),
          },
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
        // 限流等待、核查和多次调用都可能跨过文档升级，逐次在真实提交前核对。
        if (phase === 'submitting') {
          signal.throwIfAborted()
          assertRunWritable(doc)
        }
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
      ((evidence &&
        (evidence.publications.length === 0 || firstVideoPublication(replay, evidence, call))) ||
        newSubmission(row, after, call))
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
    // 复核本身会异步读取参考素材。期间有编辑就用最新文档再核一次，持续变化时保留为候选。
    let held: HeldReason | undefined
    let changed = false
    // AI 拉片另从请求内的版本引用读取历史候选，保留全量复核。
    const resultReads = isAiAnalysisType(el.nodeType) ? undefined : new Set([el.id])
    const stop = watchInputEdits(doc, resultReads, () => {
      changed = true
    })
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        changed = false
        held = await this.heldReason(
          doc,
          a,
          el,
          frozen.inputHash,
          row?.created_at ?? 0,
          signal,
          resultReads,
        )
        if (held || !changed) break
      }
      if (!held && changed) held = 'input_changed'
    } finally {
      stop()
    }
    if (!held && candidateOnly) held = 'candidate_only'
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
    if (doc.readOnly || !now || held === 'node_deleted') {
      // 节点已删除或文档已升级，产物只留在执行记录里。
      const assets = results.flatMap((r) => ('assetId' in r.value ? [r.value.assetId] : []))
      this.store.update(a.id, { cache_key: this.inputs.cacheFor(el, prepared).key() })
      return {
        state: 'stored',
        assets,
        held: held === 'canceled' ? held : !now ? 'node_deleted' : undefined,
        ...(doc.readOnly ? { note: '文档已升级为只读，产物仅保留在任务记录中' } : {}),
      }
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
    resultReads?: Set<string>,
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
        for (const dep of expect.deps ?? []) resultReads?.add(dep.nodeId)
        for (const audio of expect.sequenceScope.audioSources ?? []) resultReads?.add(audio.source)
        const problem = await this.sequenceMedia(a.ownerId, checkSignal).scopeProblem(
          doc,
          a.canvasId,
          expect.sequenceScope,
        )
        if (problem) return 'input_changed'
      }
      const p = await this.inputs.prepare(doc, now, a.ownerId, checkSignal, a.canvasId, resultReads)
      if (expect?.sequenceScope) {
        const input = this.inputs.summarize(now, p)
        const changed = planChange(
          expect,
          { inputHash: input.inputHash, planHash: this.planKey(now, input) },
          { doc, groupId: a.groupId, store: this.store },
        )
        return changed || input.inputHash !== inputHash ? 'input_changed' : undefined
      }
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
  expect?: ImpactRunOptions['expect']
  cancelRequested?: boolean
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
