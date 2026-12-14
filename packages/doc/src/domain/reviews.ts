import * as Y from 'yjs'
import { currentResult, primaryResult } from './result-selection'
import { assertWritable } from '../commands/write'
import type { PleinDoc } from '../doc'
import {
  creativeReviewKey,
  isCreativeReview,
  sameCreativeReviewTarget,
  type CreativeReview,
  type CreativeReviewTarget,
} from './review-types'
import type { CanvasElement } from '../types'

export function creativeReviewTarget(
  el: CanvasElement | undefined,
  port?: string,
): CreativeReviewTarget | undefined {
  if (!el) return undefined
  if (el.kind === 'image' || el.kind === 'video' || el.kind === 'audio')
    return el.assetId ? { kind: el.kind, assetId: el.assetId } : undefined
  const result = port === undefined ? primaryResult(el) : currentResult(el, port)
  const value = result?.value
  return result &&
    value &&
    (value.type === 'image' || value.type === 'video' || value.type === 'audio')
    ? { kind: value.type, assetId: value.assetId, resultId: result.id }
    : undefined
}

/** 缺省只读当前采用候选的结论；显式给 target 可查看保留的旧版本意见。 */
export function getCreativeReview(
  el: CanvasElement | undefined,
  target = creativeReviewTarget(el),
): CreativeReview | undefined {
  return target ? el?.reviews?.find((r) => sameCreativeReviewTarget(r.target, target)) : undefined
}

/** 验收标签数量上限；与审阅表单可勾选的问题标签数（含衔接细分）对齐。 */
export const CREATIVE_REVIEW_TAG_LIMIT = 16

/** 判废可以针对节点里任一现存候选（例如一次出四张、判废其中三张）；其他结论只记在当前采用项上。 */
function existingCandidateTarget(el: CanvasElement | undefined, target: CreativeReviewTarget) {
  if (el?.kind !== 'node' || !target.resultId) return false
  const value = el.results?.find((r) => r.id === target.resultId)?.value
  return (
    !!value &&
    value.type === target.kind &&
    (value.type === 'image' || value.type === 'video' || value.type === 'audio') &&
    value.assetId === target.assetId
  )
}

/**
 * 调用方传入审看片刻捕获的目标，迟到的操作不能给新候选写上旧结论。
 * 判为不通过（rejected）的若是当前生效的候选，同一步里撤下采用，下游不再读取它。
 */
export function recordCreativeReview(
  doc: PleinDoc,
  id: string,
  input: Pick<CreativeReview, 'target' | 'status'> & Partial<Pick<CreativeReview, 'tags' | 'note'>>,
): boolean {
  assertWritable(doc)
  const el = doc.get(id)
  const port =
    el?.kind === 'node'
      ? el.results?.find((result) => result.id === input.target.resultId)?.port
      : undefined
  if (
    !sameCreativeReviewTarget(creativeReviewTarget(el, port), input.target) &&
    !(input.status === 'rejected' && existingCandidateTarget(el, input.target))
  )
    return false
  const review: CreativeReview = {
    target: { ...input.target },
    status: input.status,
    tags: [...new Set(input.tags ?? [])]
      .filter((tag) => tag.trim())
      .slice(0, CREATIVE_REVIEW_TAG_LIMIT)
      .map((tag) => tag.slice(0, 80)),
    note: (input.note ?? '').trim().slice(0, 2000),
    at: Date.now(),
  }
  if (!isCreativeReview(review)) return false
  const existing = getCreativeReview(el, input.target)
  if (
    existing &&
    existing.status === review.status &&
    existing.note === review.note &&
    JSON.stringify(existing.tags) === JSON.stringify(review.tags)
  )
    return true
  doc.undo.stopCapturing()
  doc.ydoc.transact(() => {
    const m = doc.mutable(id)!
    let reviews = m.get('reviews')
    if (!(reviews instanceof Y.Map)) {
      reviews = new Y.Map<CreativeReview>(
        (el?.reviews ?? []).map((r) => [creativeReviewKey(r.target), r]),
      )
      m.set('reviews', reviews)
    }
    ;(reviews as Y.Map<CreativeReview>).set(creativeReviewKey(review.target), review)
    if (
      review.status === 'rejected' &&
      el?.kind === 'node' &&
      review.target.resultId !== undefined &&
      currentResult(el, port)?.id === review.target.resultId
    )
      m.set('adopted', null)
  }, doc.origin)
  doc.undo.stopCapturing()
  return true
}
