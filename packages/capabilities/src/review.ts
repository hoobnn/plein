import { creativeReviewTarget, getCreativeReview, recordCreativeReview } from '@plein/doc'
import { z } from 'zod'
import { CapabilityError, defineCapability } from './define'
import { need } from './place'

export const reviewCandidate = defineCapability({
  name: 'review_candidate',
  title: '记录候选审片意见',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  description:
    '给当前采用的媒体记录审片意见。携带 asset_id，节点还须带 result_id。仅在用户明确要求时对现存候选判废（rejected），判废当前项会撤下采用。更正误判须带原记录版本，之后可另行采用。意见不代替用户的交付批准。',
  input: z.object({
    id: z.string().min(1),
    asset_id: z.string().min(1),
    result_id: z.string().min(1).optional(),
    expected_rejected_at: z
      .number()
      .optional()
      .describe('更正判废时传 get_element 的 reviews 中原判废记录的 at'),
    status: z.enum(['pending', 'usable', 'changes', 'rejected']),
    tags: z.array(z.string().max(80)).max(8).default([]),
    note: z.string().max(2000).default(''),
  }),
  run: (ctx, a) =>
    ctx.withDoc((doc) => {
      const el = need(doc, a.id)
      if (el.locked) throw new CapabilityError('元素已锁定')
      const result = a.result_id ? el.results?.find((r) => r.id === a.result_id) : undefined
      const value = result?.value
      // 除显式更正判废外，其他结论仍只记在当前采用项上。
      const target =
        (a.status === 'rejected' || a.expected_rejected_at !== undefined) &&
        value &&
        (value.type === 'image' || value.type === 'video' || value.type === 'audio')
          ? { kind: value.type, assetId: value.assetId, resultId: result!.id }
          : creativeReviewTarget(el, result?.port)
      if (!target || target.assetId !== a.asset_id || target.resultId !== a.result_id)
        throw new CapabilityError('审片目标已变化，请重新读取候选')
      if (
        !recordCreativeReview(doc, a.id, {
          target,
          status: a.status,
          tags: a.tags,
          note: a.note,
          expectedRejectedAt: a.expected_rejected_at,
        })
      )
        throw new CapabilityError('审片结论已变化，请重新读取候选和验收记录')
      return {
        id: a.id,
        target,
        status: a.status,
        at: getCreativeReview(doc.get(a.id), target)?.at,
      }
    }),
})
export const reviewCapabilities = [reviewCandidate]
