import type { GroupRunOptions, GroupRunSummary, JobStatus, SubmissionAudit } from '@plein/protocol'
import { randomUUID } from 'node:crypto'
import { adoptLocalCallOutputs } from '../assets/output-spool'

import {
  type CallJournal,
  type CallRecord,
  type CredentialUsage,
} from '../plugins/provider-protocol'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { DB } from '../storage/db'
import {
  batchItems,
  impactDecisions,
  jobGroups,
  jobs,
  localWorkspaceAdoptions,
} from '../storage/schema'
import { jobCredentialUsage } from './credential-usage'
import { parseRecovery } from './recovery'

export type { JobStatus }

export type JobRow = typeof jobs.$inferSelect
export type GroupRow = typeof jobGroups.$inferSelect
export type DecisionRow = typeof impactDecisions.$inferSelect
export type BatchItemRow = typeof batchItems.$inferSelect

type JobPatch = Partial<
  Pick<
    JobRow,
    | 'status'
    | 'attempts'
    | 'cache_key'
    | 'cache_omit'
    | 'input'
    | 'expect'
    | 'frozen'
    | 'adoption'
    | 'recovery'
    | 'error'
    | 'started_at'
    | 'finished_at'
  >
>

/** 任务与整组运行的持久化 */
export class JobStore {
  private listeners = new Set<(id: string) => void>()
  constructor(private db: DB) {}

  onChange(fn: (id: string) => void) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed(id: string) {
    for (const fn of this.listeners) fn(id)
  }

  insert(job: {
    id: string
    ownerId: string
    canvasId: string
    nodeId: string
    groupId?: string
    nodeType: string
    /** 批准的计划（JobExpect JSON） */
    expect?: string
    /** 受理时节点采用的候选（JSON：null 或结果 id） */
    adoption?: string
  }) {
    this.db
      .insert(jobs)
      .values({
        id: job.id,
        owner_id: job.ownerId,
        canvas_id: job.canvasId,
        node_id: job.nodeId,
        group_id: job.groupId ?? null,
        node_type: job.nodeType,
        expect: job.expect ?? null,
        adoption: job.adoption ?? null,
        status: 'queued',
        created_at: Date.now(),
      })
      .run()
  }

  get(id: string): JobRow | undefined {
    return this.db.select().from(jobs).where(eq(jobs.id, id)).get()
  }

  countForNode(canvasId: string, nodeId: string): number {
    return (
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(jobs)
        .where(and(eq(jobs.canvas_id, canvasId), eq(jobs.node_id, nodeId)))
        .get()?.count ?? 0
    )
  }

  unsettledForType(canvasId: string, nodeType: string): JobRow[] {
    return this.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.canvas_id, canvasId),
          eq(jobs.node_type, nodeType),
          inArray(jobs.status, ['queued', 'running', 'failed', 'canceled']),
        ),
      )
      .all()
  }

  update(id: string, patch: JobPatch) {
    if (Object.keys(patch).length === 0) return
    // 显式传 undefined 的字段写成 NULL（与改用 Drizzle 前一致）
    const set = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v ?? null]))
    this.db.update(jobs).set(set).where(eq(jobs.id, id)).run()
    if ('status' in patch || 'recovery' in patch) this.changed(id)
  }

  /** 服务重启时还没结束的任务，按创建顺序 */
  active(): JobRow[] {
    return this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, ['queued', 'running']))
      .orderBy(asc(jobs.created_at))
      .all()
  }

  /** 重启时补齐已创建作业、批次明细尚未来得及写入关联的窗口，包括已取消和失败作业。 */
  groupJobIds(groupId: string) {
    const rows = this.db
      .select({ nodeId: jobs.node_id, id: jobs.id })
      .from(jobs)
      .where(eq(jobs.group_id, groupId))
      .orderBy(asc(jobs.created_at), sql`rowid ASC`)
      .all()
    return new Map(rows.map((r) => [r.nodeId, r.id]))
  }

  /** 一批任务，按 id 取（影响分析对照节点各个候选是哪次运行产生的） */
  many(ids: string[]): JobRow[] {
    if (!ids.length) return []
    return this.db.select().from(jobs).where(inArray(jobs.id, ids)).all()
  }

  /** 模型调用记录：读写这个任务的 calls 列 */
  journal(id: string, ownerId?: string): CallJournal {
    const read = (): Record<string, CallRecord> => JSON.parse(this.get(id)?.calls ?? '{}')
    const write = (
      calls: Record<string, CallRecord>,
      audit?: SubmissionAudit,
      retryKey?: string,
    ) => {
      const row = audit || retryKey ? this.get(id) : undefined
      // 与提交记录同一次写入，避免进程中断时把已发出的付费调用当作仍在排队。
      // 明确限流等可重试的提交失败才归还名额；远端终态和普通拒绝不归还。
      const recovery = parseRecovery(row?.recovery)
      const video = recovery.videoSubmissions
      const startKey = audit?.kind === 'submit_started' ? audit.callKey : undefined
      if (video && retryKey) recovery.videoSubmissions = video.filter((key) => key !== retryKey)
      if (video && startKey && !video.includes(startKey)) video.push(startKey)
      this.db
        .update(jobs)
        .set({
          calls: JSON.stringify(calls),
          ...(video && (startKey || retryKey) ? { recovery: JSON.stringify(recovery) } : {}),
          ...(audit
            ? {
                call_history: JSON.stringify([...JSON.parse(row?.call_history ?? '[]'), audit]),
              }
            : {}),
        })
        .where(eq(jobs.id, id))
        .run()
      this.changed(id)
    }
    return {
      id,
      get: (key) => {
        const job = this.get(id)
        if (!job) return undefined
        const record = (JSON.parse(job.calls) as Record<string, CallRecord>)[key]
        if (
          record?.state === 'fetched' &&
          ownerId &&
          ownerId !== 'local' &&
          ownerId === job.owner_id &&
          this.db
            .select()
            .from(localWorkspaceAdoptions)
            .where(eq(localWorkspaceAdoptions.ownerId, ownerId))
            .get()
        )
          adoptLocalCallOutputs(record, ownerId, id, key)
        return record
      },
      set: (key, record, audit) => write({ ...read(), [key]: record }, audit),
      delete: (key, retryable) => {
        const calls = read()
        delete calls[key]
        write(calls, undefined, retryable ? key : undefined)
      },
    }
  }

  /** dismissed 不再提示，canceled 的平台任务可能仍在生成，保留计入。 */
  credentialUsage(): CredentialUsage {
    return jobCredentialUsage(this.db.$client)
  }

  /** 人工决策、旧未知证据和活动调用/排队状态一次落盘；失败时全部回滚。 */
  manualRecovery(
    id: string,
    action: 'resubmit' | 'attach' | 'dismiss',
    keys: string[],
    patch: JobPatch,
    remoteId?: string,
  ) {
    if (action === 'attach' && (keys.length !== 1 || !remoteId))
      throw new Error('挂回任务必须指定唯一原调用和平台任务 ID')
    this.db.transaction((tx) => {
      const row = tx.select().from(jobs).where(eq(jobs.id, id)).get()
      if (!row) throw new Error('任务不存在')
      const calls = JSON.parse(row.calls) as Record<string, CallRecord>
      const history = JSON.parse(row.call_history) as Array<
        SubmissionAudit & { previousError?: string; previousMessage?: string }
      >
      for (const key of keys.length ? keys : ['']) {
        const old = calls[key]
        history.push({
          id: randomUUID(),
          at: Date.now(),
          callKey: key,
          kind: `manual_${action}`,
          ...old?.trace,
          ...(old ? { previousState: old.state } : {}),
          ...(old && 'at' in old ? { previousAt: old.at } : {}),
          ...(old?.state === 'unknown' ? { previousMessage: old.message } : {}),
          ...(row.error ? { previousError: row.error } : {}),
          ...(remoteId ? { remoteId } : {}),
        })
        if (action === 'resubmit') delete calls[key]
        if (action === 'dismiss' && old && old.state !== 'done') old.dismissed = true
        if (action === 'attach')
          calls[key] = {
            state: 'pending',
            remoteId: remoteId!,
            ...(old?.trace ? { trace: old.trace } : {}),
            ...(old?.provider ? { provider: old.provider } : {}),
            ...(old?.model ? { model: old.model } : {}),
            ...(old?.capability ? { capability: old.capability } : {}),
            ...(old?.credentialId ? { credentialId: old.credentialId } : {}),
            ...(old?.credentialFingerprint
              ? { credentialFingerprint: old.credentialFingerprint }
              : {}),
            ...(old?.credentialLabel ? { credentialLabel: old.credentialLabel } : {}),
            ...(old?.credentialSource ? { credentialSource: old.credentialSource } : {}),
            ...(old?.credentialVoice ? { credentialVoice: old.credentialVoice } : {}),
          }
      }
      tx.update(jobs)
        .set({ ...patch, calls: JSON.stringify(calls), call_history: JSON.stringify(history) })
        .where(eq(jobs.id, id))
        .run()
    })
    this.changed(id)
  }

  /** 画布最近的任务，新的在前 */
  recent(canvasId: string, limit: number): JobRow[] {
    return this.db
      .select()
      .from(jobs)
      .where(eq(jobs.canvas_id, canvasId))
      .orderBy(desc(jobs.created_at), sql`rowid DESC`)
      .limit(limit)
      .all()
  }

  /** 最近窗口外仍可能阻止下一次生成的任务。只看每个节点最新一条，兼容旧作业未写 recovery 的分支。 */
  olderRecoveryCandidates(canvasId: string, through: number): JobRow[] {
    return this.db.$client
      .prepare(
        `WITH nodes AS (SELECT DISTINCT node_id FROM jobs WHERE canvas_id = ?)
       SELECT j.* FROM nodes
       JOIN jobs AS j ON j.rowid = (
         SELECT rowid FROM jobs WHERE canvas_id = ? AND node_id = nodes.node_id
         ORDER BY created_at DESC, rowid DESC LIMIT 1
       )
       WHERE j.created_at <= ?
         AND (j.status IN ('queued', 'running')
           OR json_extract(CASE WHEN json_valid(j.recovery) THEN j.recovery END, '$.state')
              IN ('submit_unknown', 'remote_pending', 'fetch_failed')
           OR EXISTS (
             SELECT 1 FROM json_each(CASE WHEN json_valid(j.calls) THEN j.calls END) AS c
             WHERE json_extract(CASE WHEN c.type = 'object' THEN c.value END, '$.state')
                IN ('unknown', 'submitting', 'pending', 'fetched')
           ))
       ORDER BY j.created_at DESC, j.rowid DESC`,
      )
      .all(canvasId, canvasId, through) as JobRow[]
  }

  /** 使用 jobs_node 索引，每个节点最多读一行；同毫秒用插入顺序区分。 */
  latestForNodes(canvasId: string, nodeIds: readonly string[]): JobRow[] {
    if (nodeIds.length > 100) throw new RangeError('每次最多查询 100 个节点')
    const uniqueNodes = [...new Set(nodeIds)]
    if (!uniqueNodes.length) return []

    // 这条接口会被分镜面板按节点轮询。原实现为每个节点发一条查询，
    // 100 个节点会放大成 100 次往返。让每个 requested 节点在 jobs_node
    // 索引上做一次倒序 seek，仍保留 rowid 作为同毫秒插入顺序的 tie-breaker，
    // 然后用 rowid 回表，既只有一次 SQL 往返，也不扫描每个节点的历史任务。
    const placeholders = uniqueNodes.map(() => '(?)').join(',')
    const rows = this.db.$client
      .prepare(
        `WITH requested(node_id) AS (VALUES ${placeholders}),
              latest(node_id, row_id) AS (
                SELECT node_id,
                       (SELECT newer.rowid
                          FROM jobs AS newer
                         WHERE newer.canvas_id = ?
                           AND newer.node_id = requested.node_id
                         ORDER BY newer.created_at DESC, newer.rowid DESC
                         LIMIT 1)
                  FROM requested
              )
        SELECT j.*
          FROM jobs AS j
          JOIN latest AS l ON l.row_id = j.rowid`,
      )
      .all(...uniqueNodes, canvasId) as JobRow[]
    const byNode = new Map(rows.map((row) => [row.node_id, row]))
    return uniqueNodes.flatMap((nodeId) => {
      const row = byNode.get(nodeId)
      return row ? [row] : []
    })
  }

  recentGroups(canvasId: string, limit: number): GroupRow[] {
    return this.db
      .select()
      .from(jobGroups)
      .where(eq(jobGroups.canvas_id, canvasId))
      .orderBy(desc(jobGroups.created_at), sql`rowid DESC`)
      .limit(limit)
      .all()
  }

  insertGroup(g: {
    id: string
    ownerId: string
    canvasId: string
    frameId: string
    options: GroupRunOptions & { scope?: string; rerun?: string[] }
    targets: string[]
  }) {
    this.db
      .insert(jobGroups)
      .values({
        id: g.id,
        owner_id: g.ownerId,
        canvas_id: g.canvasId,
        frame_id: g.frameId,
        options: JSON.stringify(g.options),
        targets: JSON.stringify(g.targets),
        status: 'running',
        created_at: Date.now(),
      })
      .run()
  }

  group(id: string): GroupRow | undefined {
    return this.db.select().from(jobGroups).where(eq(jobGroups.id, id)).get()
  }

  finishGroup(id: string, status: 'done' | 'canceled', summary: GroupRunSummary) {
    this.db
      .update(jobGroups)
      .set({ status, summary: JSON.stringify(summary), finished_at: Date.now() })
      .where(eq(jobGroups.id, id))
      .run()
  }

  /** 停止请求先持久化，避免关闭服务时异步收尾尚未完成，重启又开始调度。 */
  requestGroupCancel(group: GroupRow) {
    this.db
      .update(jobGroups)
      .set({ options: JSON.stringify({ ...JSON.parse(group.options), cancelRequested: true }) })
      .where(eq(jobGroups.id, group.id))
      .run()
  }

  activeGroups(): GroupRow[] {
    return this.db
      .select()
      .from(jobGroups)
      .where(eq(jobGroups.status, 'running'))
      .orderBy(asc(jobGroups.created_at))
      .all()
  }

  /** 节点在某个时间之后创建的任务（判断晚返回的结果是不是已被更新的运行取代） */
  newerJobs(canvasId: string, nodeId: string, after: number): JobRow[] {
    return this.db
      .select()
      .from(jobs)
      .where(
        and(eq(jobs.canvas_id, canvasId), eq(jobs.node_id, nodeId), sql`created_at > ${after}`),
      )
      .all()
  }

  // ── 批次快照 ──

  insertBatchItems(rows: BatchItemRow[]) {
    if (!rows.length) return
    this.db.insert(batchItems).values(rows).run()
  }

  /** 清单确认与批准输入同一事务落库，进程重启也不会丢失批准边界。 */
  insertApprovedGroup(group: Parameters<JobStore['insertGroup']>[0], items: BatchItemRow[]) {
    this.db.transaction(() => {
      this.insertGroup(group)
      this.insertBatchItems(items)
    })
  }

  batchItems(groupId: string, page?: { offset: number; limit: number }): BatchItemRow[] {
    const query = this.db
      .select()
      .from(batchItems)
      .where(eq(batchItems.group_id, groupId))
      .orderBy(asc(batchItems.seq))
    return page ? query.limit(page.limit).offset(page.offset).all() : query.all()
  }

  batchItem(groupId: string, nodeId: string): BatchItemRow | undefined {
    return this.db
      .select()
      .from(batchItems)
      .where(and(eq(batchItems.group_id, groupId), eq(batchItems.node_id, nodeId)))
      .get()
  }

  updateBatchItem(
    groupId: string,
    nodeId: string,
    patch: Partial<
      Pick<BatchItemRow, 'frozen_hash' | 'job_id' | 'outcome' | 'result_id' | 'reason'>
    >,
  ) {
    this.db
      .update(batchItems)
      .set({ ...patch, updated_at: Date.now() })
      .where(and(eq(batchItems.group_id, groupId), eq(batchItems.node_id, nodeId)))
      .run()
  }

  /** 每组等重新审查的目标数 */
  reviewCounts(groupIds: string[]): Map<string, number> {
    if (!groupIds.length) return new Map()
    const rows = this.db
      .select({ group: batchItems.group_id, n: sql<number>`count(*)` })
      .from(batchItems)
      .where(and(inArray(batchItems.group_id, groupIds), eq(batchItems.outcome, 'review')))
      .groupBy(batchItems.group_id)
      .all()
    return new Map(rows.map((r) => [r.group, r.n]))
  }

  // ── 保留决定 ──

  insertDecision(d: Omit<DecisionRow, 'revoked_at'>) {
    this.db.insert(impactDecisions).values(d).run()
  }

  /** 执行只看这个节点最后一条未撤销的决定，不受历史展示条数限制。 */
  activeDecision(canvasId: string, nodeId: string): DecisionRow | undefined {
    return this.db
      .select()
      .from(impactDecisions)
      .where(
        and(
          eq(impactDecisions.canvas_id, canvasId),
          eq(impactDecisions.node_id, nodeId),
          sql`revoked_at IS NULL`,
        ),
      )
      .orderBy(desc(impactDecisions.created_at), sql`rowid DESC`)
      .limit(1)
      .get()
  }

  /** 按画布分析时一次取齐每个节点的有效决定，避免反复读取全画布的历史。 */
  activeDecisions(canvasId: string): Map<string, DecisionRow> {
    const rows = this.db.$client
      .prepare(`
      WITH ranked AS (
        SELECT rowid AS row_id,
               ROW_NUMBER() OVER (PARTITION BY node_id ORDER BY created_at DESC, rowid DESC) AS position
        FROM impact_decisions
        WHERE canvas_id = ? AND revoked_at IS NULL
      )
      SELECT d.* FROM impact_decisions AS d JOIN ranked AS r ON r.row_id = d.rowid
      WHERE r.position = 1
    `)
      .all(canvasId) as DecisionRow[]
    return new Map(rows.map((d) => [d.node_id, d]))
  }

  /** 画布的保留决定，新的在前 */
  decisions(canvasId: string, limit = 200): DecisionRow[] {
    return this.db
      .select()
      .from(impactDecisions)
      .where(eq(impactDecisions.canvas_id, canvasId))
      .orderBy(desc(impactDecisions.created_at), sql`rowid DESC`)
      .limit(limit)
      .all()
  }

  /** 撤销：记录留着，只记下撤销时间；没找到或已撤销时返回 false */
  revokeDecision(canvasId: string, id: string): boolean {
    const r = this.db
      .update(impactDecisions)
      .set({ revoked_at: Date.now() })
      .where(
        and(
          eq(impactDecisions.id, id),
          eq(impactDecisions.canvas_id, canvasId),
          sql`revoked_at IS NULL`,
        ),
      )
      .run()
    return r.changes > 0
  }
}
