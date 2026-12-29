import { canonicalHash } from '../hash'
import { type CanvasElement, createDoc, currentResult, type Edge, type PleinDoc } from '@plein/doc'
import type {
  BatchDependency,
  BatchItem,
  BatchOutcome,
  BatchStage,
  ImpactRunOptions,
  PreparedInput,
  StoryboardAudioSource,
} from '@plein/protocol'
import type { FlowGraph } from '@plein/flow'
import * as Y from 'yjs'
import { adoptionSnapshot } from './adoption'
import { parseRecovery, reviewError } from './recovery'
import { executionEdgeAllowed, runGraph } from './graph'
import { reviewedQuote, quoteKey } from './quote'
import type { Inspection, NodeRuns } from './runs'
import type { BatchItemRow, JobRow, JobStore } from './store'

/**
 * 批准的计划：执行前重新准备，与它对不上就不提交（付费节点），记为需要重新审查。
 * - inputHash：用户确认过的实际输入（单节点生成时的 expect，或批次启动时就能算出的输入）
 * - planHash + deps：上游也在本批次里还要重新生成时，输入要到提交前才定下来；
 *   冻结所有已知来源和连线，只有本批次待生成的上游可以换成这次的产物
 */
export interface JobExpect {
  /**
   * 受理时定下的「只进候选」策略：常规媒体重跑一个已经有采用结果的节点时为 true。
   * 持久在任务上，取回、挂回与重启都沿用受理时的判定，不被返回时的当前值改写；
   * 核查后重新提交是新的受理时点，会和采用基线一起按当时的采用重算。
   * 旧任务没有这个字段：保持原来的自动采用。
   */
  candidateOnly?: boolean
  /** 受理时没有可批准的实际输入，任务不能在排队期间变为可付费执行。 */
  unprepared?: true
  inputHash?: string
  planHash?: string
  deps?: BatchDependency[]
  /** 仍在等待上游时，冻结本节点以及全部上游来源。 */
  sources?: { nodeId: string; hash: string }
  /** 影响报告和修改方案明确批准的调用上限及报价。 */
  budget?: { maxCalls: number; quoteKey: string; approval: string; inputHash?: string }
  sequenceScope?: {
    canvasId: string
    boardId: string
    sequenceId: string
    shotIds: string[]
    clipInstanceIds: string[]
    audioSources?: StoryboardAudioSource[]
  }
}

type BatchReview = Pick<JobExpect, 'sources' | 'budget'>
interface StoredBatchInput {
  kind: 'plein-reviewed-batch-input'
  version: 1
  input: PreparedInput
  review: BatchReview
}
interface StoredReviewedInput {
  kind: 'plein-reviewed-sequence-input'
  version: 1
  input: PreparedInput
  sequenceScope: NonNullable<JobExpect['sequenceScope']>
}
export function storeReviewedInput(
  input: PreparedInput,
  scope?: JobExpect['sequenceScope'],
): string {
  const stored: PreparedInput | StoredReviewedInput = scope
    ? { kind: 'plein-reviewed-sequence-input', version: 1, input, sequenceScope: scope }
    : input
  return JSON.stringify(stored)
}
function readReviewedInput(raw: string): BatchReview & {
  input: PreparedInput
  sequenceScope?: JobExpect['sequenceScope']
} {
  const value = JSON.parse(raw) as PreparedInput | StoredReviewedInput | StoredBatchInput
  if ('kind' in value && value.kind === 'plein-reviewed-batch-input') {
    if (value.version !== 1 || !value.input || !(value.review?.sources || value.review?.budget))
      throw new Error('保存的批次确认信息损坏，请重新检查')
    return { input: value.input, ...value.review }
  }
  if ('kind' in value && value.kind === 'plein-reviewed-sequence-input') {
    if (
      value.version !== 1 ||
      !value.input ||
      !value.sequenceScope ||
      !Array.isArray(value.sequenceScope.shotIds) ||
      !Array.isArray(value.sequenceScope.clipInstanceIds)
    )
      throw new Error('保存的序列审核范围损坏，请重新检查')
    return { input: value.input, sequenceScope: value.sequenceScope }
  }
  return { input: value as PreparedInput }
}

/** 一次同步读取或同一份静态快照内复用，不能跨越对活动文档的编辑。 */
export function indexBatchEdges(doc: PleinDoc) {
  const incoming = new Map<string, Edge[]>()
  for (const edge of doc.edges()) {
    if (!executionEdgeAllowed(doc, edge)) continue
    const id = edge.to[0]
    const edges = incoming.get(id)
    if (edges) edges.push(edge)
    else incoming.set(id, [edge])
  }
  return incoming
}

/** 只冻结会改变输入的文档事实，排除布局、运行进度、审核及交付意见。 */
export function batchSourceKey(
  doc: PleinDoc,
  el: CanvasElement,
  incoming?: ReadonlyMap<string, readonly Edge[]>,
): string {
  const edges = incoming
    ? (incoming.get(el.id) ?? [])
    : [...doc.edges()].filter((edge) => edge.to[0] === el.id && executionEdgeAllowed(doc, edge))
  return canonicalHash({
    name: el.name,
    kind: el.kind,
    nodeType: el.nodeType,
    version: el.nodeVersion,
    params: el.params,
    assetId: el.assetId,
    text: el.text,
    ports: el.ports,
    edges: edges
      .map(({ id, from, to, order }) => ({ id, from, to, order }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  })
}

/**
 * 同一份快照内按需建图。审核时绑定全部已知来源；入队后，只放宽本批次
 * 待生成依赖的结果身份（另由 deps 核对），连线、@ 引用和间接上游仍然冻结。
 */
export function sourceHashes(doc: PleinDoc) {
  let graph: FlowGraph | undefined
  let edges: ReturnType<typeof indexBatchEdges> | undefined
  const keys = new Map<string, string>()
  return (nodeId: string, deps: BatchDependency[] = []) => {
    graph ??= runGraph(doc)
    edges ??= indexBatchEdges(doc)
    const changing = new Set([nodeId, ...deps.map((d) => d.nodeId)])
    const ids = [nodeId, ...[...graph.ancestors(nodeId)].sort()]
    return canonicalHash(
      ids.map((id) => {
        const el = doc.get(id)
        if (!el) return [id, null]
        const key = keys.get(id) ?? batchSourceKey(doc, el, edges)
        keys.set(id, key)
        return [id, key, changing.has(id) ? null : (currentResult(el)?.id ?? null)]
      }),
    )
  }
}

export function parseExpect(raw: string | null | undefined): JobExpect | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as JobExpect
  } catch {
    return undefined
  }
}

/** 批次快照需要的运行能力（NodeRuns 提供） */
export interface BatchHost extends Pick<NodeRuns, 'cachedCandidate' | 'priceOf'> {
  readonly store: JobStore
  inspect(
    doc: PleinDoc,
    el: CanvasElement,
    ownerId: string,
    signal: AbortSignal,
  ): Promise<Inspection>
  resultMatches(el: CanvasElement, inspection: Inspection): boolean
  planKey(el: CanvasElement, input: PreparedInput): string
}

/**
 * 批次启动时定下每个目标：执行阶段、批准的实际输入、待解析的依赖与原因。
 * 沿用的前提是自己的结果有效且本批次里没有要重新生成的上游；上游要重新生成的，
 * 输入要等上游出结果才知道，先记依赖和上游当时的结果，提交前再冻结
 */
export async function snapshotBatch(
  host: BatchHost,
  g: { id: string; canvas_id: string; owner_id: string },
  source: PleinDoc,
  targets: string[],
  graph: FlowGraph,
  opts: {
    force?: boolean
    rerun: Set<string>
    expect?: ImpactRunOptions['expect']
    /** 用户确认保留的过期结果也算沿用 */
    kept?: (el: CanvasElement, inspection: Inspection) => Promise<boolean>
  },
  signal: AbortSignal,
) {
  // 调用方持有 live Doc；只在本次副本里复用检查结果，避免 await 期间的编辑混入快照。
  const snapshot = new Y.Doc()
  let doc: PleinDoc | undefined
  try {
    Y.applyUpdate(snapshot, Y.encodeStateAsUpdate(source.ydoc))
    doc = createDoc(snapshot, { schedule: () => {} })
    const inBatch = new Set(targets)
    const expected = new Map(opts.expect?.map((e) => [e.nodeId, e]))
    if (opts.expect && expected.size !== inBatch.size) throw reviewError('确认过的节点已变化')
    const budgets = new Map<string, NonNullable<JobExpect['budget']>>()
    const sources = sourceHashes(doc)
    const inspections = new Map<string, Inspection>()
    const fresh = new Map<string, boolean>()
    for (const id of inBatch) {
      const el = doc.get(id)
      if (!el) {
        if (opts.expect) throw reviewError('确认过的节点已删除')
        continue
      }
      const inspection = await host.inspect(doc, el, g.owner_id, signal)
      if (opts.expect) {
        const approved = expected.get(id)
        const quote = reviewedQuote(host, el, inspection, sources)
        if (!approved || approved.approval !== quote.approval)
          throw reviewError('输入、候选或费用与确认时不同')
        // 记录本次比对的价格。检查其他节点期间，模型配置可能已经更新。
        budgets.set(id, {
          maxCalls: approved.maxCalls,
          approval: approved.approval,
          inputHash: inspection.input.inputHash,
          quoteKey: quoteKey(quote),
        })
      }
      inspections.set(id, inspection)
      const reusable = !opts.force && !opts.rerun.has(id)
      fresh.set(
        id,
        reusable && (host.resultMatches(el, inspection) || !!(await opts.kept?.(el, inspection))),
      )
    }
    const now = Date.now()
    const rows: BatchItemRow[] = []
    for (const [seq, id] of targets.entries()) {
      const el = doc.get(id)
      if (!el) continue
      const ups = [...graph.ancestors(id)].filter((u) => inBatch.has(u))
      const rerunUps = ups.filter((u) => !fresh.get(u))
      const deps: BatchDependency[] = []
      for (const u of rerunUps) {
        const upstream = doc.get(u)
        const r = upstream && currentResult(upstream)
        deps.push(r ? { nodeId: u, resultId: r.id } : { nodeId: u })
      }
      const { input } = inspections.get(id)!
      const review: BatchReview = {}
      if (deps.length)
        review.sources = {
          nodeId: id,
          hash: sources(id, deps),
        }
      const budget = budgets.get(id)
      if (budget) review.budget = budget
      const stored: PreparedInput | StoredBatchInput =
        review.sources || review.budget
          ? { kind: 'plein-reviewed-batch-input', version: 1, input, review }
          : input
      let stage: BatchStage = 'run'
      let reason: string | undefined
      if (fresh.get(id) && !rerunUps.length) {
        stage = 'reuse'
        reason = '参数和输入都没变，沿用当前结果'
      } else if (!deps.length && input.status !== 'ready') {
        stage = 'blocked'
        reason = input.blocked.map((b) => b.message).join('；')
      } else if (deps.length) reason = '等上游生成后再定实际输入'
      rows.push({
        group_id: g.id,
        node_id: id,
        seq,
        stage,
        reason: reason ?? null,
        input_hash: !deps.length && input.inputHash ? input.inputHash : null,
        // 批准时的采用身份：等待上游期间改选过候选，后续结果不能顶掉它
        adoption: adoptionSnapshot(doc, el, currentResult(el)?.id ?? null) ?? null,
        plan_hash: host.planKey(el, input),
        deps: JSON.stringify(deps),
        input: JSON.stringify(stored),
        frozen_hash: null,
        job_id: null,
        outcome: 'pending',
        result_id: null,
        updated_at: now,
      })
    }
    host.store.insertBatchItems(rows)
  } finally {
    doc?.destroy()
    snapshot.destroy()
  }
}

/** 批次里一个目标提交时带的计划 */
export function expectOf(item: BatchItemRow): JobExpect {
  const deps = JSON.parse(item.deps) as BatchDependency[]
  const reviewed = item.input ? readReviewedInput(item.input) : undefined
  const scope = {
    ...(reviewed?.sequenceScope ? { sequenceScope: reviewed.sequenceScope } : {}),
    ...(reviewed?.sources ? { sources: reviewed.sources } : {}),
    ...(reviewed?.budget ? { budget: reviewed.budget } : {}),
  }
  if (item.input_hash)
    return { inputHash: item.input_hash, ...(deps.length ? { deps } : {}), ...scope }
  // 只有明确纳入批次的上游可以稍后提供输入。批外补齐结果或换线不能让阻断项自动获批。
  if (!deps.length && item.stage === 'blocked') return { unprepared: true, ...scope }
  return { ...(item.plan_hash ? { planHash: item.plan_hash } : {}), deps, ...scope }
}

/**
 * 计划有没有变：变了返回原因（给人看），没变返回 undefined。
 * deps 里每个上游现在的结果要么还是启动时那个，要么是本批次产生的
 */
export function planChange(
  expect: JobExpect,
  now: { inputHash?: string; planHash: string },
  ctx: { doc: PleinDoc; groupId?: string | null; store: JobStore },
): string | undefined {
  if (expect.unprepared || (expect.inputHash !== undefined && now.inputHash !== expect.inputHash))
    return '实际输入与确认时不同'
  if (expect.planHash && expect.planHash !== now.planHash) return '节点的参数或模型与确认时不同'
  if (
    expect.sources &&
    sourceHashes(ctx.doc)(expect.sources.nodeId, expect.deps) !== expect.sources.hash
  )
    return '节点、已知来源或连线与确认时不同'
  for (const dep of expect.deps ?? []) {
    const up = ctx.doc.get(dep.nodeId)
    if (dep.sourceKey && (!up || batchSourceKey(ctx.doc, up) !== dep.sourceKey))
      return `「${up?.name ?? dep.nodeId}」的内容或连线与清单不同`
    const r = up && currentResult(up)
    if (!r && dep.resultId && expect.sources) return '上游已确认的结果被删除'
    if (!r || r.id === dep.resultId) continue
    if (ctx.groupId) {
      if (ctx.store.batchItem(ctx.groupId, dep.nodeId)?.result_id === r.id) continue
      if (ctx.store.get(r.runId)?.group_id === ctx.groupId) continue
    }
    return `上游「${up.name ?? dep.nodeId}」的结果换成了本批次以外的`
  }
  return undefined
}

/** 批准时命中的候选可能在等待期间消失；不能因此把零次调用升级为付费生成。 */
export function budgetChange(
  host: BatchHost,
  el: CanvasElement,
  inspection: Inspection,
  expect: JobExpect,
  submitting: boolean,
  doc: PleinDoc,
) {
  const budget = expect.budget
  if (!budget) return
  const quote = reviewedQuote(host, el, inspection, sourceHashes(doc))
  if (
    (!expect.sources ||
      (budget.maxCalls === 0 && quote.calls > 0) ||
      budget.inputHash === inspection.input.inputHash) &&
    quote.approval !== budget.approval
  )
    return '输入、候选或费用与确认时不同'
  if (
    quoteKey(quote) !== budget.quoteKey ||
    ((submitting || !quote.cached) && quote.calls > budget.maxCalls)
  )
    return '平台调用次数或费用与确认时不同'
}

/** 任务结束后对应的批次结局 */
export function outcomeOf(job: JobRow | undefined): BatchOutcome {
  if (!job) return 'failed'
  if (job.status === 'succeeded') return 'succeeded'
  if (job.status === 'canceled') return 'canceled'
  if (job.status === 'failed' && parseRecovery(job.recovery).state === 'review') return 'review'
  return job.status === 'failed' ? 'failed' : 'running'
}

export function batchItem(row: BatchItemRow): BatchItem {
  return {
    nodeId: row.node_id,
    seq: row.seq,
    stage: row.stage as BatchStage,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.input_hash ? { inputHash: row.input_hash } : {}),
    deps: JSON.parse(row.deps) as BatchDependency[],
    ...(row.input ? { input: readReviewedInput(row.input).input } : {}),
    ...(row.frozen_hash ? { frozenHash: row.frozen_hash } : {}),
    ...(row.job_id ? { jobId: row.job_id } : {}),
    outcome: row.outcome as BatchOutcome,
    ...(row.result_id ? { resultId: row.result_id } : {}),
    updatedAt: row.updated_at,
  }
}
