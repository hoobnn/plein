import { setTimeout as delay } from 'node:timers/promises'
import {
  CapabilityError,
  capabilityFor,
  need,
  resultSummary,
  rowPage,
  shotsOf,
} from '@plein/capabilities'
import type { StoryboardBatchPlan } from '@plein/protocol'
import { isAiAnalysisType } from '@plein/nodes'
import { z } from 'zod'
import { NodeRunError } from '../plugins/provider-protocol'
import { RUN_LIMIT } from './approvals'
import type { ServerContext } from './tool-registry'
import { InspectNodeInput, preparedInputPage } from './input-view'
import { CodedToolError, toToolResult } from './mcp'

const id = z.string().min(1).max(200)
const serverCapability = capabilityFor<ServerContext>()

/** 单次等待运行结果的上限：Codex 默认 60 秒工具超时，留出余量 */
export const MAX_WAIT_S = 50

/** 确认卡片里的元素名（找不到时给 id） */
const elName = (ctx: ServerContext, elId: string) =>
  ctx.withDoc((doc) => {
    const el = doc.get(elId)
    return el ? `「${el.name ?? el.kind}」` : elId
  })

/** 预检只读且可能很慢。停止时立刻退出等待，迟到的结果不能触发审批或提交。 */
async function previewRun(ctx: ServerContext, nodeId: string) {
  const { canvasId, ownerId, runs, execution } = ctx.env
  const pending = runs.preview(canvasId, nodeId, ownerId)
  if (!execution) return pending
  const { signal } = execution.abort
  let stop!: () => void
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
  try {
    const input = await Promise.race([pending, stopped])
    execution.assertOpen()
    return input
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

async function submitNode(
  ctx: ServerContext,
  nodeId: string,
  seconds: number,
  expectedHash?: string,
  prechecked = false,
) {
  const { env } = ctx
  let runId: string
  try {
    // 无需审批的普通节点复用刚完成的预检。批准后和显式指定哈希的调用必须重新核对。
    const input = prechecked ? undefined : await previewRun(ctx, nodeId)
    env.execution?.assertOpen()
    if (input && expectedHash && (input.status !== 'ready' || input.inputHash !== expectedHash))
      throw new CodedToolError('input_changed', '实际输入已变化，请重新用 inspect_node_input 核对')
    // 外部 MCP 不经过 prepare，按实际输入锁定普通模型任务，不能代用户确认 AI 拉片。
    const lock = input?.capability && !isAiAnalysisType(input.nodeType)
    const inputHash = expectedHash ?? (lock ? input.inputHash : undefined)
    const expect = inputHash ? { inputHash } : lock ? { unprepared: true as const } : undefined
    // 复核轮次后同步入队并记账，任务执行前仍要按持久化的哈希再次复核。
    runId = env.runs.start(env.canvasId, nodeId, env.ownerId, undefined, expect)
  } catch (err) {
    if (err instanceof NodeRunError) throw new CapabilityError(err.message)
    throw err
  }
  env.onRun?.(nodeId, runId)
  return waitRun(ctx, nodeId, runId, seconds)
}

export const runNode = serverCapability({
  name: 'run_node',
  title: '运行节点',
  description: `运行节点并返回 run_id；调用模型的节点会产生费用。最多等待 ${MAX_WAIT_S} 秒，超时后用 wait_for_run 携带该 run_id 续等。上游节点需要先有结果。`,
  group: 'run',
  where: 'server',
  effect: 'run',
  // 生成视频要确认，节点名写进确认；always 用统一句式。mode 只用于说法，
  // 要不要问由调度层兜底：rules 里返回 null 就不问，声明关不掉通用回退
  approval: (a, ctx, { changes, mode }) => {
    const node = elName(ctx, a.id)
    const type = ctx.withDoc((doc) => doc.get(a.id)?.nodeType)
    if (type && isAiAnalysisType(type))
      return { reason: `按已预检的输入运行 AI 拉片${node}，将调用模型`, ids: [a.id] }
    const capability = type ? ctx.nodes.latest(type)?.def.capability : undefined
    if (mode === 'always') return { reason: `运行 ${node}`, ids: [a.id] }
    if (capability === 'video.generate')
      return { reason: `生成视频 ${node}（较贵、较慢）`, ids: [a.id] }
    if (changes.runCount >= RUN_LIMIT)
      return { reason: `运行 ${node}：这一轮已经运行了 ${changes.runCount} 次`, ids: [a.id] }
    return null
  },
  // 输入预检：不花钱地看一次实际输入，状态不对就拦下，不进审批
  prepare: async (a, ctx) => {
    const input = await previewRun(ctx, a.id)
    if (input.status !== 'ready')
      return {
        answer: {
          content: [{ type: 'text', text: input.blocked.map((b) => b.message).join('\n') }],
          isError: true,
        },
      }
    const analysis = isAiAnalysisType(input.nodeType)
    if (analysis && !a.expected_input_hash)
      throw new CodedToolError(
        'needs_user',
        '请先用 inspect_node_input 展示实际输入，用户确认后将 inputHash 作为 expected_input_hash 传给 run_node',
      )
    if (a.expected_input_hash && input.inputHash !== a.expected_input_hash)
      throw new CodedToolError('input_changed', '实际输入已变化，请重新用 inspect_node_input 核对')
    // 即使在自动模式，模型拉片也需要独立确认这一版实际输入。
    if (analysis)
      return {
        request: {
          reason: `使用 ${input.model?.title ?? '所选模型'} 运行 AI 拉片${elName(ctx, a.id)}，请确认已审阅实际输入`,
          ids: [a.id],
        },
        detail: { inputHash: input.inputHash, model: input.model },
      }
    const hash = input.inputHash
    if (!a.expected_input_hash && hash)
      return {
        serialize: true,
        run: async (_choice, approvalId) =>
          toToolResult(await submitNode(ctx, a.id, a.wait_seconds, hash, !approvalId)),
      }
    return null
  },
  input: z.object({
    id,
    expected_input_hash: id
      .optional()
      .describe('AI 拉片必填。用 inspect_node_input 审阅后传 inputHash，输入变化时拒绝运行'),
    wait_seconds: z.number().min(0).max(MAX_WAIT_S).default(MAX_WAIT_S),
  }),
  run: (ctx, a) => submitNode(ctx, a.id, a.wait_seconds, a.expected_input_hash),
})

export const inspectNodeInput = serverCapability({
  name: 'inspect_node_input',
  title: '检查节点实际输入',
  description:
    '只读检查节点的提示词、参考顺序、模型和音色。传 run_id 读取该任务提交时冻结的输入，不传读取当前预检。默认返回字段目录，完整原文用 field_path（/prompt、/refs、/inputs、/model、/notices、/blocked）；数组沿 next_offset，文字沿 next_text_offset 续读，并携带 expected_version。complete 只表示当前字段读完。',
  group: 'read',
  where: 'server',
  effect: 'read',
  input: InspectNodeInput.extend({ run_id: id.optional() }),
  run: async (ctx, a) => {
    try {
      if (a.run_id) {
        const row = ctx.env.runs.ownedJob(ctx.env.canvasId, a.run_id, ctx.env.ownerId)
        if (!row || row.node_id !== a.id)
          throw new CodedToolError('not_found', '当前节点没有这个任务')
        const input = ctx.env.runs.jobInfo(row).input
        if (!input) throw new CapabilityError('这个任务没有保存提交时的输入')
        return { ...preparedInputPage(input, a), run_id: row.id }
      }
      return preparedInputPage(await previewRun(ctx, a.id), a)
    } catch (err) {
      if (err instanceof NodeRunError) throw new CapabilityError(err.message)
      throw err
    }
  },
})

export const waitForRun = serverCapability({
  name: 'wait_for_run',
  title: '等待结果',
  description: `继续等待一次运行，最多 ${MAX_WAIT_S} 秒。优先传入 run_node 返回的 run_id 继续跟踪同一任务；省略时等待节点当前任务。`,
  group: 'run',
  where: 'server',
  effect: 'read',
  input: z.object({
    id,
    run_id: id.optional(),
    wait_seconds: z.number().min(0).max(MAX_WAIT_S).default(MAX_WAIT_S),
  }),
  run: (ctx, { id, run_id, wait_seconds }) => {
    if (run_id) {
      const row = ctx.env.runs.ownedJob(ctx.env.canvasId, run_id, ctx.env.ownerId)
      if (!row || row.node_id !== id) throw new CodedToolError('not_found', '当前节点没有这个任务')
      return waitRun(ctx, id, row.id, wait_seconds)
    }
    const run = ctx.withDoc((doc) => need(doc, id).run)
    if (!run) throw new CapabilityError('这个节点还没运行过')
    return waitRun(ctx, id, run.id, wait_seconds)
  },
})

export const cancelRun = serverCapability({
  name: 'cancel_run',
  title: '取消运行',
  description:
    '取消节点正在进行的任务。传入 run_id 时只停止这一次；节点已经开始另一任务时保留新任务并报告变化。省略时取消该节点当前运行。',
  group: 'run',
  where: 'server',
  effect: 'edit',
  input: z.object({ id, run_id: id.optional() }),
  run: (ctx, { id, run_id }) => {
    const current = ctx.withDoc((doc) => need(doc, id).run)
    if (
      (!run_id || run_id === current?.id) &&
      current?.status !== 'running' &&
      current?.status !== 'queued'
    )
      return '节点没有正在运行的任务'
    try {
      ctx.env.runs.cancel(ctx.env.canvasId, id, run_id)
      return '已请求取消'
    } catch (err) {
      if (err instanceof NodeRunError && err.code === 'run_changed')
        throw new CodedToolError('stale', err.message)
      if (err instanceof NodeRunError) throw new CapabilityError(err.message)
      throw err
    }
  },
})

export const runFlow = serverCapability({
  name: 'run_flow',
  title: '运行上下游',
  description:
    '从一个节点出发批量运行，和画布上的“运行到此处 / 运行下游”是同一套调度：upstream 运行它和它的全部上游（没改动的沿用旧结果），downstream 重新运行它并跟着重跑输入变了的下游。会产生费用，通常需要用户确认。立即返回 group_id，用 wait_for_group 等结果。',
  group: 'run',
  where: 'server',
  effect: 'run',
  approval: (a, ctx) => ({
    reason: `${a.scope === 'upstream' ? '运行到' : '运行下游：'}${elName(ctx, a.id)}`,
    ids: [a.id],
  }),
  input: z.object({
    id,
    scope: z.enum(['upstream', 'downstream']),
    force: z.boolean().default(false).describe('忽略缓存，范围内全部重新运行'),
  }),
  run: (ctx, a) => {
    const { env } = ctx
    try {
      const started = env.runs.runFlow(env.canvasId, a.id, env.ownerId, {
        scope: a.scope,
        force: a.force,
      })
      env.onGroup?.(started.groupId)
      return { group_id: started.groupId, total: started.total }
    } catch (err) {
      if (err instanceof NodeRunError) throw new CapabilityError(err.message)
      throw err
    }
  },
})

export const runNodes = serverCapability({
  name: 'run_nodes',
  title: '批量运行节点',
  description:
    '一次运行多个指定节点（1 到 50 个），和界面多选后“运行”是同一套调度。指定节点总是重新运行，实际用到的 @ 卡片素材先准备，已有有效结果的沿用。会产生费用，通常需要用户确认。立即返回 group_id，用 wait_for_group 等结果。',
  group: 'run',
  where: 'server',
  effect: 'run',
  approval: (a, ctx) => {
    const ids = ctx.withDoc((doc) => ctx.env.runs.previewBatchTargets(doc, a.ids))
    const picked = new Set(a.ids)
    const count = ids.filter((id) => !picked.has(id)).length
    const names = ids
      .slice(0, 3)
      .map((id) => elName(ctx, id))
      .join('、')
    return {
      reason: `批量运行 ${ids.length} 个节点${count ? `（含 ${count} 个素材准备项，已有有效结果的沿用）` : ''}，包括${names}${ids.length > 3 ? ' 等' : ''}`,
      ids,
    }
  },
  input: z.object({
    ids: z.array(id).min(1).max(50).describe('要运行的节点 id，重复项会合并'),
  }),
  run: (ctx, a) => {
    const { env } = ctx
    try {
      const started = env.runs.runBatch(env.canvasId, a.ids[0]!, a.ids, env.ownerId)
      env.onGroup?.(started.groupId)
      return { group_id: started.groupId, total: started.total }
    } catch (err) {
      if (err instanceof NodeRunError) throw new CapabilityError(err.message)
      throw err
    }
  },
})

export const runFrame = serverCapability({
  name: 'run_frame',
  title: '整组运行',
  description:
    '整组运行一个分组框里的节点（按连线顺序，没改动的沿用旧结果）。默认不含视频节点，video=true 才包括。会产生费用，需要用户确认。立即返回 group_id，用 wait_for_group 等结果。',
  group: 'run',
  where: 'server',
  effect: 'run',
  approval: (a, ctx) => ({
    reason: `整组运行 ${elName(ctx, a.frame_id)}${a.video ? '（包括视频）' : ''}`,
    ids: [a.frame_id],
  }),
  input: z.object({
    frame_id: id,
    video: z.boolean().default(false).describe('是否包含视频节点（贵且慢）'),
    force: z.boolean().default(false),
  }),
  run: (ctx, a) => {
    const { env } = ctx
    try {
      const started = env.runs.runGroup(env.canvasId, a.frame_id, env.ownerId, {
        video: a.video,
        force: a.force,
      })
      env.onGroup?.(started.groupId)
      return { group_id: started.groupId, total: started.total }
    } catch (err) {
      if (err instanceof NodeRunError) throw new CapabilityError(err.message)
      throw err
    }
  },
})

export const waitForGroup = serverCapability({
  name: 'wait_for_group',
  requiresCanvas: false,
  title: '等待整组结果',
  description: `等待一次整组 / 上下游运行结束，最多 ${MAX_WAIT_S} 秒；返回各状态的节点数。`,
  group: 'run',
  where: 'server',
  effect: 'read',
  input: z.object({
    group_id: id,
    wait_seconds: z.number().min(0).max(MAX_WAIT_S).default(MAX_WAIT_S),
  }),
  run: async (ctx, { group_id, wait_seconds }) => {
    const deadline = Date.now() + wait_seconds * 1000
    for (;;) {
      const state = ctx.env.runs.groupState(group_id, ctx.env.ownerId)
      if (!state) throw new CapabilityError(`没有运行记录 ${group_id}`)
      if (state.status !== 'running' || Date.now() >= deadline) return state
      await delay(500, undefined, { signal: ctx.env.execution?.abort.signal })
    }
  },
})

export const listStale = serverCapability({
  name: 'list_stale',
  title: '检查过期结果',
  description:
    '列出结果已经过期、需要重跑的节点：stale 是自己的参数或输入改了的，upstream 是因为上游过期跟着要重跑的。',
  group: 'run',
  where: 'server',
  effect: 'read',
  input: z.object({}),
  run: (ctx) => ctx.env.runs.staleNodes(ctx.env.canvasId, ctx.env.ownerId),
})

async function waitRun(ctx: ServerContext, nodeId: string, runId: string, seconds: number) {
  // 停止只中断对话里的等待。已提交的任务仍由任务系统跟踪，先完成时也要清掉超时计时器。
  const finished = new AbortController()
  const turn = ctx.env.execution?.abort.signal
  const signal = turn ? AbortSignal.any([turn, finished.signal]) : finished.signal
  const status = await Promise.race([
    ctx.env.runs.wait(runId),
    delay(seconds * 1000, 'running' as const, { signal }),
  ]).finally(() => finished.abort())
  return ctx.withDoc((doc) => {
    const el = doc.get(nodeId)
    const run = el?.run?.id === runId ? el.run : undefined
    const error =
      run?.error ??
      (status === 'failed'
        ? ctx.env.runs.ownedJob(ctx.env.canvasId, runId, ctx.env.ownerId)?.error
        : undefined)
    const results = (el?.results ?? []).filter((r) => r.runId === runId).map(resultSummary)
    return {
      run_id: runId,
      status,
      ...(run?.progress !== undefined && status === 'running' ? { progress: run.progress } : {}),
      ...(error ? { error } : {}),
      ...(run?.message && status === 'running' ? { message: run.message } : {}),
      results,
    }
  })
}

const StoryboardRun = z.object({
  id: id.describe('分镜节点'),
  role: z.enum(['image', 'video', 'speech', 'sfx']),
  sequence_id: id.optional().describe('本次叙事映射的精确序列；关联多个序列时必须明确选择'),
  shot_ids: z.array(id).min(1).max(500).optional().describe('只跑这些镜头；不填补齐全部镜头'),
  reuse_existing: z
    .boolean()
    .optional()
    .describe('沿用已有采用结果；默认全部补缺、指定镜头出新候选'),
  preview_only: z
    .boolean()
    .default(false)
    .describe('只读生成清单，不执行；可用返回 token 确认相同范围'),
  token: id.optional().describe('已审阅清单的短期 token；不可跨范围或服务重启后沿用'),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('仅续读清单使用，传上一页 next_offset、原 token 和 preview_only=true'),
})

async function storyboardPlan(ctx: ServerContext, a: z.output<typeof StoryboardRun>) {
  if (a.offset !== undefined && (!a.token || !a.preview_only))
    throw new CapabilityError('清单续读需要原 token 和 preview_only=true，请勿携带 offset 提交')
  const { env } = ctx
  try {
    if (a.token) {
      const plan = ctx.storyboardBatches.get(env.canvasId, a.id, env.ownerId, a.token)
      if (
        plan.request.role !== a.role ||
        (a.sequence_id !== undefined &&
          (plan.request.sequenceId ?? plan.scope?.sequenceId) !== a.sequence_id) ||
        (a.reuse_existing !== undefined && plan.request.reuseExisting !== a.reuse_existing) ||
        (a.shot_ids &&
          JSON.stringify(plan.request.shotIds) !== JSON.stringify([...new Set(a.shot_ids)]))
      )
        throw new CapabilityError('清单范围与请求不一致，请重新检查')
      return plan
    }
    const shotIds =
      a.shot_ids ??
      ctx.withDoc((doc) => {
        const shots = shotsOf(need(doc, a.id))
        if (!shots.length) throw new CapabilityError(`${a.id} 不是分镜节点，或还没有镜头`)
        return shots.map((shot) => shot.id)
      })
    return await ctx.storyboardBatches.preview(env.canvasId, a.id, env.ownerId, {
      shotIds,
      role: a.role,
      ...(a.sequence_id ? { sequenceId: a.sequence_id } : {}),
      reuseExisting: a.reuse_existing ?? a.shot_ids === undefined,
    })
  } catch (error) {
    if (error instanceof NodeRunError) throw new CapabilityError(error.message)
    throw error
  }
}

function storyboardReview(plan: StoryboardBatchPlan) {
  const { token: _token, ...review } = plan
  return review
}

function storyboardPage(plan: StoryboardBatchPlan, offset = 0) {
  return rowPage(plan.rows, offset, (rows, page) => ({
    status: 'ready_for_review',
    plan: { ...plan, rows },
    ...page,
    next: !page.complete
      ? '传相同 id、role、token、preview_only=true 和 offset=next_offset 继续审阅。'
      : plan.summary.run
        ? '完整审阅清单后调用 run_storyboard，携带相同 id、role 和 token，不带 offset。'
        : '本次没有需要运行的任务。',
  }))
}

function nothingToRun(plan: StoryboardBatchPlan) {
  return { ...storyboardPage(plan), status: 'nothing_to_run' }
}

async function commitStoryboard(ctx: ServerContext, plan: StoryboardBatchPlan) {
  const { env } = ctx
  try {
    const result = await ctx.storyboardBatches.commit(
      env.canvasId,
      plan.sourceId,
      env.ownerId,
      plan.token,
      env.execution?.assertOpen,
    )
    if ('changed' in result)
      return {
        ...storyboardPage(result.changed),
        status: 'input_changed',
        next: '输入或任务已变化，原批准未执行。按 next_offset 和新 token 分页重新审阅，再用 run_storyboard 携带新 token 提交。',
      }
    env.onGroup?.(result.started.groupId)
    return { group_id: result.started.groupId, total: result.started.total, summary: plan.summary }
  } catch (error) {
    if (error instanceof NodeRunError) throw new CapabilityError(error.message)
    throw error
  }
}

export const runStoryboard = serverCapability({
  name: 'run_storyboard',
  title: '批量运行分镜',
  description:
    '批量运行分镜的一类节点：image、video、speech、sfx。与界面共用清单，列明实际输入、准备、沿用、阻塞、跳过及费用未知。preview_only=true 只预检；默认补齐未完成项，指定 shot_ids 默认出新候选。会话按确认模式批准具体清单，批准后只提交原 token；输入变化返回 input_changed 和新清单，必须重新审阅。所有类型返回 group_id，用 wait_for_group 等待。',
  group: 'run',
  where: 'server',
  effects: ['read', 'run'],
  effect: (a) => (a.preview_only ? 'read' : 'run'),
  approval: (a, ctx) => {
    const what = { image: '分镜图', video: '镜头视频', speech: '配音', sfx: '音效' }[a.role] ?? ''
    return { reason: `批量生成${elName(ctx, a.id)}的${what}`, ids: [a.id] }
  },
  // 先出批次清单：preview 只读；要生成的先请用户审阅，批准后只提交原 token
  prepare: async (raw, ctx) => {
    const a = StoryboardRun.parse(raw)
    const plan = await storyboardPlan(ctx, a)
    ctx.env.execution?.assertOpen()
    if (a.preview_only) return { answer: toToolResult(storyboardPage(plan, a.offset)) }
    if (!plan.summary.run) return { answer: toToolResult(nothingToRun(plan)) }
    const review = storyboardReview(plan)
    return {
      request: { storyboardBatch: review },
      detail: { plan: review },
      next: '具体批量清单已展示给用户。调用 await_approval 等原调用结果，不重复调用 run_storyboard；若返回 input_changed，重新审阅新清单后再请求确认。',
      // 批准后的恢复入口由调度器串行化；无需确认的直接执行不再排队（外层已串行化）
      serialize: true,
      run: async () => {
        ctx.env.execution?.assertOpen()
        return toToolResult(await commitStoryboard(ctx, plan))
      },
    }
  },
  input: StoryboardRun,
  run: async (ctx, raw) => {
    const a = StoryboardRun.parse(raw)
    const plan = await storyboardPlan(ctx, a)
    if (a.preview_only) return storyboardPage(plan, a.offset)
    if (!plan.summary.run) return nothingToRun(plan)
    return commitStoryboard(ctx, plan)
  },
})
