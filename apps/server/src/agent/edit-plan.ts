import { CapabilityError, capabilityFor, clip } from '@plein/capabilities'
import {
  type EditEstimate,
  type EditPlan,
  ApplyEditPlan,
  EditScope,
  selectedRuns,
} from '@plein/protocol'
import { z } from 'zod'

import { NodeRunError } from '../plugins/provider-protocol'
import type { ServerContext } from './tools'

/** 提出修改方案的工具名：会话据此把确认单显示成方案卡片 */
export const PROPOSE_EDIT = 'propose_edit'
export const APPLY_EDIT = 'apply_edit_plan'

const id = z.string().min(1).max(200)
const serverCapability = capabilityFor<ServerContext>()

const plansOf = (ctx: ServerContext) => {
  if (!ctx.env.plans) throw new CapabilityError('这里不能用修改方案')
  return ctx.env.plans
}

const rethrow = (err: unknown): never => {
  if (err instanceof NodeRunError) throw new CapabilityError(err.message)
  throw err
}

const cost = (e: EditEstimate) =>
  e.calls === 0
    ? '不调用平台'
    : `调用平台 ${e.calls} 次，${
        e.cost.currency
          ? `约 ${Number(e.cost.amount.toFixed(2))} ${e.cost.currency}${e.cost.unknown ? `，另有 ${e.cost.unknown} 次价格未知` : ''}`
          : '价格未知'
      }`

const shotLabel = (s: { shot?: { no?: number } }) => (s.shot?.no ? `第 ${s.shot.no} 镜` : undefined)

const show = (v: unknown) => (typeof v === 'string' ? clip(v, 200) : v)

/** 给模型看的方案摘要 */
export function planBrief(plan: EditPlan) {
  return {
    plan_id: plan.id,
    status: plan.status,
    summary: plan.summary,
    targets: plan.targets.map((t) => ({
      id: t.nodeId,
      name: t.name,
      ...(t.shot ? { shot_id: t.shot.id, shot: shotLabel(t) } : {}),
      changes: t.changes.map((c) => ({
        field: c.key,
        before: show(c.before),
        after: show(c.after),
      })),
      refs: t.refs.map(
        (r) => `${r.name}：送 ${r.sent.length} 张${r.reason ? `（${r.reason}）` : ''}`,
      ),
      ...(t.issues.length ? { issues: t.issues.map((i) => i.message) } : {}),
    })),
    steps: selectedRuns(plan.steps).map(({ node: s, reuse, conditional, maxCalls }) => ({
      id: s.nodeId,
      name: s.name,
      ...(s.shot ? { shot: shotLabel(s) } : {}),
      stage: s.stage,
      scope: s.scope,
      maxCalls,
      ...(reuse ? { cached: true } : {}),
      ...(conditional ? { conditional: true } : {}),
    })),
    keep: plan.keep.map((k) => `${k.name}：${k.reason}`),
    untouched: plan.untouched,
    estimate: {
      text: cost(plan.estimate.text),
      images: cost(plan.estimate.images),
      full: cost(plan.estimate.full),
    },
    ...(plan.changed ? { changed: plan.changed } : {}),
    ...(plan.revised ? { revised_by_user: plan.revised } : {}),
    ...(plan.applied
      ? {
          applied: {
            scope: plan.applied.scope,
            targets: plan.applied.targets,
            nodes: plan.applied.nodes,
            ...(plan.applied.groupId ? { group_id: plan.applied.groupId } : {}),
          },
        }
      : {}),
  }
}

/** 执行结果给模型的下一步提示 */
export function applyNext(plan: EditPlan) {
  if (plan.status === 'stale')
    return '批准后目标变了，旧方案没有执行。重新看一下这些节点，再用 propose_edit 提出新方案。'
  if (!plan.applied?.groupId) return '文字已经写进画布，没有调用平台。'
  if (plan.applied.scope === 'images')
    return '文字已经写进画布，仅生成候选图，保留原采用结果。用 wait_for_group 等结果，再用 view_media 审阅；是否采用由用户决定。'
  return '文字已经写进画布，方案里的节点开始运行：用 wait_for_group 等结果，跑完用 view_media 看效果。'
}

const proposeEdit = serverCapability({
  name: PROPOSE_EDIT,
  title: '提出修改方案',
  description:
    '修改已有镜头 / 节点（如“让第三镜头更紧张”）前先出方案：给出每个目标节点要改的参数（提示词、台词等，按键合并），返回目标与字段前后值、改完后实际送入的参考、要重做的节点和执行阶段、保留项，以及三种批准范围（text 只改文字 / images 只出候选图 / full 完整方案）的预计调用次数和费用。不改画布、不调用平台；用户批准后才执行，批准时目标变了不会执行旧方案。',
  group: 'run',
  where: 'server',
  effect: 'read',
  input: z.object({
    summary: z.string().min(1).max(300).describe('一句话说明这次要改成什么样'),
    edits: z
      .array(
        z.object({
          id: id.describe('要改的节点'),
          params: z.record(z.string(), z.unknown()).describe('要改的参数，只给出改动的键'),
        }),
      )
      .min(1)
      .max(50),
  }),
  run: async (ctx, a) => {
    try {
      const plan = await plansOf(ctx).propose(ctx.env.canvasId, ctx.env.ownerId, a)
      return {
        ...planBrief(plan),
        next: '把方案告诉用户，请用户选择批准范围，再用 apply_edit_plan 按用户选的范围执行。',
      }
    } catch (err) {
      return rethrow(err)
    }
  },
  // 方案即确认单：不经审批模式直接建卡片，用户在卡片上选范围后服务端按范围执行
  prepare: async (a, ctx, { onEditPlan }) => {
    // 没有修改方案服务时（部分环境不带 plans）走普通调用
    if (!ctx.env.plans) return null
    const plans = ctx.env.plans
    const plan = await plansOf(ctx).propose(ctx.env.canvasId, ctx.env.ownerId, a)
    return {
      request: { reason: plan.summary, ids: plan.targets.map((t) => t.nodeId) },
      card: plan,
      detail: { plan: planBrief(plan) },
      next: '方案卡片已经给用户看了，用户会选只改文字、只出候选图或完整方案，也可能在卡片上逐项改字段、去掉某个目标或某个步骤。用一句话说明方案要点，然后调用 await_approval 等用户选择；用户批准后服务端直接按范围执行并返回最终方案（以返回里的 targets、applied 为准，revised_by_user / skipped_by_user 表示用户改过），不要再调用 apply_edit_plan。',
      run: async (choice, approvalId) => {
        const pick = ApplyEditPlan.catch({ scope: 'text' }).parse(choice)
        try {
          const apply = async () => {
            ctx.env.execution?.assertOpen()
            return applyEdit.run(ctx, {
              plan_id: plan.id,
              scope: pick.scope,
              ...(pick.only ? { only: pick.only } : {}),
              ...(pick.skip ? { skip: pick.skip } : {}),
            })
          }
          const out = (await (ctx.env.execution
            ? ctx.env.execution.serialize(apply)
            : apply())) as Record<string, unknown>
          return JSON.stringify(
            {
              ...out,
              scope: pick.scope,
              ...(pick.skip?.length ? { skipped_by_user: pick.skip } : {}),
            },
            null,
            1,
          )
        } catch (err) {
          if (!(err instanceof CapabilityError)) throw err
          return { content: [{ type: 'text', text: err.message }], isError: true }
        } finally {
          const now = plans.get(plan.id, ctx.env.ownerId)
          if (now) onEditPlan?.(approvalId ?? '', now)
        }
      },
    }
  },
})

const applyEdit = serverCapability({
  name: APPLY_EDIT,
  title: '执行修改方案',
  description:
    '按用户批准的范围执行 propose_edit 提出的方案：text 只把文字写进画布（不调用平台），images 写入文字并只生成候选图、保留原采用结果，full 执行全部步骤。only 只批准部分目标（目标节点 id 或镜头 id），skip 列出用户不想重做的步骤（节点 id）。方案绑定的对象在提出后变了时不执行，返回 stale，要重新提出。',
  group: 'run',
  where: 'server',
  effects: ['edit', 'run'],
  effect: (a) => (a.scope === 'text' ? 'edit' : 'run'),
  // 智能体自己执行修改方案（没经过方案卡片）：要生成就先问，范围写进确认
  approval: (a) => ({
    reason: a.scope === 'images' ? '按修改方案生成候选图' : '按修改方案执行全部生成步骤',
    ids: [],
  }),
  input: z.object({
    plan_id: id,
    scope: EditScope,
    only: z.array(id).min(1).max(200).optional(),
    skip: z.array(id).max(200).optional(),
  }),
  run: async (ctx, a) => {
    try {
      const plans = plansOf(ctx)
      // 副本可能保留完全相同的元素 id 和文档版本。写入和排队必须在同一张画布。
      const pending = plans.get(a.plan_id, ctx.env.ownerId)
      if (pending && pending.canvasId !== ctx.env.canvasId)
        throw new CapabilityError('此方案属于其他画布，请切回提出方案的画布或重新提出')
      const plan = await plans.apply(
        a.plan_id,
        ctx.env.ownerId,
        {
          scope: a.scope,
          ...(a.only ? { only: a.only } : {}),
          ...(a.skip ? { skip: a.skip } : {}),
        },
        {
          write: (fn) => ctx.withDoc(fn),
          onGroup: (g) => ctx.env.onGroup?.(g),
          assertOpen: ctx.env.execution?.assertOpen,
        },
      )
      return { ...planBrief(plan), next: applyNext(plan) }
    } catch (err) {
      return rethrow(err)
    }
  },
})

export const editPlanCapabilities = [proposeEdit, applyEdit]
