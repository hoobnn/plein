import { type CanvasElement, currentResult } from '@plein/doc'
import type { PreparedInput } from '@plein/protocol'
import { canonicalHash } from '../hash'
import type { Inspection, NodeRuns } from './runs'

/** 生成视频每条单独提交。图片即使多张也只提交一次，本地任务不调用平台。 */
export function quoteFor(runs: Pick<NodeRuns, 'priceOf'>, input: PreparedInput) {
  const count = Number(input.params.count)
  const calls = !input.capability
    ? 0
    : input.nodeType === 'plein/video' && Number.isInteger(count) && count > 0
      ? count
      : 1
  const price = calls ? runs.priceOf(input.model) : undefined
  return {
    calls,
    ...(price ? { price: { amount: price.amount * calls, currency: price.currency } } : {}),
  }
}

export function quoteKey({ calls, price }: ReturnType<typeof quoteFor>) {
  return canonicalHash({ calls, price })
}

/** 不包含检查时间、布局或进度。缓存候选和采用的结果分别绑定，避免由免费沿用悄悄转为付费。 */
export function reviewedQuote(
  runs: Pick<NodeRuns, 'resultMatches' | 'cachedCandidate' | 'priceOf' | 'planKey'>,
  el: CanvasElement,
  inspection: Inspection,
  sources: (nodeId: string) => string,
) {
  const { input } = inspection
  const quote = quoteFor(runs, input)
  const current = currentResult(el)?.id
  const hit = runs.resultMatches(el, inspection) ? current : runs.cachedCandidate(el, inspection)
  const approval = canonicalHash({
    nodeId: el.id,
    nodeType: input.nodeType,
    inputHash: input.inputHash,
    // 一个上游未完成时实际输入没有哈希，其余已知来源和模型选择仍须绑定。
    pending: input.inputHash
      ? undefined
      : { plan: runs.planKey(el, input), sources: sources(el.id) },
    status: input.status,
    blocked: input.blocked,
    refs: input.refs,
    sent: input.inputHash ? undefined : input.sent,
    model: input.model,
    current,
    hit,
    quote,
  })
  return { ...quote, approval, ...(hit ? { cached: { resultId: hit } } : {}) }
}
