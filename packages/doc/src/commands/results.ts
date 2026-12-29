import * as Y from 'yjs'
import { type PleinDoc, SYSTEM_ORIGIN } from '../doc'
import { newAdoptionRevision } from '../ids'
import { isRejectedResult } from '../domain/review-types'
import {
  fixedReferencedResultIds,
  fixedResultHolders,
  relatedOutputIds,
  type FixedResultReference,
} from '../domain/fixed-references'
import {
  deleteResultItems,
  ensureResultsContainer,
  insertResultsFront,
  readResults,
  replaceResults,
  resultIndexes,
  resultsContainer,
  RESULTS_RECORDED_KEY,
  type ResultRemovalReceipt,
} from '../results'
import { write } from './write'

import { type NodeResult, type NodeRun } from '../types'

// ── 节点结果 ──────────────────────────────────────────

/** 每个节点最多保留的结果数，超出时丢弃最旧的 */
export const MAX_RESULTS = 48

/**
 * 删除生成历史里的结果记录（可撤销，一次调用一步）。
 * 只删文档里的记录，不删除资产文件；被删的是节点当前显式采用的结果时，
 * 节点回到「尚未采用」，不自动换成别的候选。节点或结果不存在时跳过。
 *
 * 逐条删除容器里的目标项，不整份重写数组：这样撤销只会还原被删的那几条，
 * 系统在这期间加入的候选与采用状态都留着。
 *
 * 传入 canvasId 时，正被固定剪辑精确引用的候选（及其关联输出）会被保留，
 * 需要先解除固定再删 —— 删掉就断了片段返工和文件来源。
 */
export function removeResults(
  doc: PleinDoc,
  items: ReadonlyArray<{ elementId: string; resultId: string }>,
  opts: { canvasId?: string | null } = {},
): number {
  return removeResultsWithReceipt(doc, items, opts).removed
}

/** 这次删除被固定剪辑挡下的候选 */
export interface KeptFixedResult {
  elementId: string
  resultId: string
  /** 仍在引用它的固定片段；`resultId` 可能只是那条固定视频的关联输出 */
  holders: FixedResultReference[]
}

/**
 * 删除结果，并留下「只撤销这一次删除」的凭据。
 *
 * 凭据让撤销不必依赖全局撤销栈：远端把节点整个删掉之后，栈里那一步已经
 * 失效，Yjs 会跳过它去撤更早的操作，把别的编辑撤掉。凭据记着每个来源
 * 当时的容器身份，可以先核对这一步还撤得回来。
 */
export function removeResultsWithReceipt(
  doc: PleinDoc,
  items: ReadonlyArray<{ elementId: string; resultId: string }>,
  opts: { canvasId?: string | null } = {},
): { removed: number; receipt: ResultRemovalReceipt[]; kept: KeptFixedResult[] } {
  if (doc.readOnly || items.length === 0) return { removed: 0, receipt: [], kept: [] }
  const byElement = new Map<string, Set<string>>()
  for (const { elementId, resultId } of items) {
    const ids = byElement.get(elementId)
    if (ids) ids.add(resultId)
    else byElement.set(elementId, new Set([resultId]))
  }
  // 正被固定剪辑用着的候选不能删：片段还要靠它返工，文件来源也要能核对。
  // 关联输出（视频配对的尾帧等）一同保留，否则返工时配不上对。
  // 每次删除都按当前文档重算，确认期间新固定进来的引用也会被挡下。
  const kept: KeptFixedResult[] = []
  if (opts.canvasId) {
    const elements = [...doc.elements()]
    for (const [elementId, ids] of byElement) {
      const el = doc.get(elementId)
      if (!el?.results?.length) continue
      const holders = fixedResultHolders(elements, {
        canvasId: opts.canvasId,
        nodeId: elementId,
        results: el.results,
      })
      if (!holders.size) continue
      // 先从每个固定候选展开它的完整关联输出（视频 + 配对尾帧等），再和请求集合取交集。
      // 只请求删尾帧、固定的是那条视频时也要挡下 —— 只按请求的 id 查引用会漏。
      const guard = new Map<string, FixedResultReference[]>()
      for (const [fixedId, refs] of holders) {
        for (const related of relatedOutputIds(el.results, fixedId)) {
          if (!guard.has(related)) guard.set(related, refs)
        }
      }
      const blocked = new Set<string>()
      for (const id of ids) {
        const used = guard.get(id)
        if (!used) continue
        blocked.add(id)
        kept.push({ elementId, resultId: id, holders: used })
      }
      for (const id of blocked) ids.delete(id)
      if (!ids.size) byElement.delete(elementId)
    }
  }
  if (!byElement.size) return { removed: 0, receipt: [], kept }
  // 单次调用独立成一步撤销，不与相邻的删除或编辑合并。
  doc.undo.stopCapturing()
  let outcome: { removed: number; receipt: ResultRemovalReceipt[] }
  try {
    // 旧格式节点还没有新容器时，先用系统写入把旧数据搬进新容器：
    // 容器创建不进用户的撤销栈，用户那一步撤销只还原被删的候选。
    // 根本没有这条记录的节点不建容器 —— 删不存在的东西不该留下痕迹。
    doc.ydoc.transact(() => {
      for (const [elementId, resultIds] of byElement) {
        const m = doc.elementMaps.get(elementId)
        if (!(m instanceof Y.Map)) continue
        // 按有效结果读取预检：旧键里可能混着 null 或结构不完整的记录，
        // 直接读原始数组会在 r.id 上抛错，正常的删除和撤销都做不了。
        const source = readResults(m)
        if (!source.some((r) => resultIds.has(r.id))) continue
        ensureResultsContainer(m)
      }
    }, SYSTEM_ORIGIN)
    outcome = write(doc, () => {
      let removed = 0
      const receipt: ResultRemovalReceipt[] = []
      for (const [elementId, resultIds] of byElement) {
        const m = doc.mutable(elementId)
        if (!m) continue
        const container = resultsContainer(m)
        if (!container) continue
        const indexes = resultIndexes(container, resultIds)
        if (!indexes.length) continue
        removed += deleteResultItems(container, indexes)
        // 用户明确删过：结果归新端接管，旧端迟到的候选不会再复活。
        m.set(RESULTS_RECORDED_KEY, true)
        const adopted = m.get('adopted')
        if (typeof adopted === 'string' && resultIds.has(adopted)) m.set('adopted', null)
        receipt.push({ elementId, container, resultIds: [...resultIds] })
      }
      return { removed, receipt }
    })
  } finally {
    doc.undo.stopCapturing()
  }
  // 记下这次删除在撤销栈上的位置：撤销前要核对它仍是栈顶。
  // 事务提交之后才拿得到栈项。
  const stackItem = doc.undo.undoStack.at(-1)
  for (const entry of outcome.receipt) entry.stackItem = stackItem
  return { ...outcome, kept }
}

/**
 * 只撤销一次删除。
 *
 * 走 Yjs 自己的撤销：它按相对位置还原，顺序正确，也自带 Redo ——
 * 删掉 [A,B,C,D] 里的 A、B，期间系统加入 S，撤销后是 [S,A,B,C,D]，
 * 不是按旧下标硬插出来的 [A,S,B,C,D]。
 *
 * 但 Yjs 的撤销会跳过已经失效的栈项去撤更早的操作，远端把来源节点删掉
 * 之后就会误撤别的编辑。所以先核对：
 * - 这次删除仍是撤销栈顶（有更新的本地操作就不动它）；
 * - 至少一个来源还在，而且还是当时那个容器（节点被删后重建就不算）。
 * 都不成立就如实报告「撤不回来」，不去碰全局撤销栈。
 */
export function undoResultRemoval(
  doc: PleinDoc,
  receipt: readonly ResultRemovalReceipt[],
): { undone: boolean; reason?: string } {
  if (doc.readOnly) return { undone: false, reason: '画布已变为只读，无法撤销。' }
  if (!receipt.length) return { undone: false, reason: '没有可撤销的删除记录。' }
  // 来源还在、容器还是当时那个，才撤得回来。
  // 远端把来源节点删掉之后，栈里那一步已失效：Yjs 会跳过它去撤更早的
  // 操作，把别的编辑撤掉 —— 这种情况下如实报告，不去碰全局撤销栈。
  const alive = receipt.some((entry) => {
    const m = doc.elementMaps.get(entry.elementId)
    return m instanceof Y.Map && resultsContainer(m) === entry.container
  })
  if (!alive) return { undone: false, reason: '删除的来源已不存在，这一步撤不回来了。' }
  // 还有更新的本地操作：这一步已经不是栈顶，不动它。
  const stackItem = receipt.find((entry) => entry.stackItem !== undefined)?.stackItem
  if (stackItem !== undefined && doc.undo.undoStack.at(-1) !== stackItem)
    return { undone: false, reason: '删除之后已有其他操作，请用 ⌘Z 逐步撤销。' }
  const undone = doc.undo.undo()
  if (!undone) return { undone: false, reason: '删除的来源已不存在，这一步撤不回来了。' }
  return { undone: true }
}
/**
 * 整份替换节点的结果记录（系统写入，不进撤销栈）。
 *
 * 用于导入重映射、检查点恢复这类「整份内容换掉」的场景；
 * 用户删除走 `removeResults`，逐条插删才留得住撤销引用。
 */
export function setResults(doc: PleinDoc, id: string, results: readonly NodeResult[]) {
  if (doc.readOnly) return
  doc.ydoc.transact(() => {
    const m = doc.mutable(id)
    if (!m) return
    replaceResults(m, results)
  }, SYSTEM_ORIGIN)
}

/**
 * 采用某个结果（可撤销）。
 *
 * resultId=null 沿用旧约定，清除显式选择并回到最新结果。
 *
 * 显式人工采用会同时写一个版本记号（`adoptionRevision`），记号存在撤销范围之外：
 * 撤销这次采用只还原采用项，记号仍留在文档里 —— 历史要能证明用户当时确实
 * 动过手。A → B → A 的最终采用项与最初一样，记号却不同。
 *
 * 系统写入（addResults、缓存沿用）不写记号。
 */
export function adoptResult(doc: PleinDoc, id: string, resultId: string | null) {
  if (resultId !== null && isRejectedResult(doc.get(id), resultId)) return
  write(doc, () => {
    const m = doc.mutable(id)
    if (!m) return
    if (resultId === null) m.delete('adopted')
    else if (m.get('adopted') !== resultId) m.set('adopted', resultId)
  })
}

/**
 * 显式人工采用：独立一步撤销，并写下版本记号。
 *
 * 所有人工采用入口（审片器、生成历史、任务面板、候选检视）都走这里：
 * 相邻 300ms 内的改字或另一次采用各自独立撤销，不被合并成一步。
 *
 * 记号写在同一个事务里，但存放在撤销范围之外：
 * - 撤销这次采用只还原采用项，记号留在文档里 —— 历史要能证明用户动过手；
 * - A → B → A 最终采用项与最初一样，记号却不同。
 */
/** 候选已删除或已判废时拒绝采用，保留当前选择及其版本记号。 */
export function adoptResultManually(doc: PleinDoc, id: string, resultId: string | null): boolean {
  const el = doc.get(id)
  if (doc.readOnly || !el) return false
  if (
    resultId !== null &&
    (!el.results?.some((r) => r.id === resultId) || isRejectedResult(el, resultId))
  )
    return false
  doc.undo.stopCapturing()
  try {
    write(doc, () => {
      const m = doc.mutable(id)
      if (!m) return
      if (resultId === null) m.delete('adopted')
      else if (m.get('adopted') !== resultId) m.set('adopted', resultId)
      // 记号所在的映射在撤销范围之外，这个事务被撤销时它不会跟着回滚。
      doc.adoptionRevisions.set(id, newAdoptionRevision())
    })
  } finally {
    doc.undo.stopCapturing()
  }
  return true
}

/**
 * 写入运行状态（服务端或本地运行器调用）。系统写入，不进撤销栈。
 * run 为 null 时清除。
 */
export function writeRun(doc: PleinDoc, id: string, run: NodeRun | null) {
  if (doc.readOnly) return
  doc.ydoc.transact(() => {
    const m = doc.mutable(id)
    if (!m) return
    if (run) m.set('run', run)
    else m.delete('run')
  }, SYSTEM_ORIGIN)
}

/**
 * 追加一次运行的结果（插到最前），并采用其中第一个。系统写入，不进撤销栈。
 * adopt 为 false 时只进候选历史、当前结果不变（晚返回、输入已经改过的结果待用户采用）
 *
 * 候选限额不能挤掉正在使用的结果，也不能拆散其视频 / 尾帧等关联输出，
 * 更不能挤掉固定剪辑正在引用的候选：那些片段还要靠它返工。
 */
export function addResults(
  doc: PleinDoc,
  id: string,
  results: NodeResult[],
  opts: { adopt?: boolean; canvasId?: string | null } = {},
) {
  if (doc.readOnly || results.length === 0) return
  doc.ydoc.transact(() => {
    const m = doc.mutable(id)
    if (!m) return
    // 先把旧格式的数据搬进新容器，再读旧候选：顺序反了旧候选会被新键遮掉。
    const container = ensureResultsContainer(m)
    const old = readResults(m)
    const list = [...results, ...old]
    const chosen =
      opts.adopt === false
        ? m.get('adopted') === null
          ? undefined
          : (old.find((r) => r.id === m.get('adopted')) ?? old[0])
        : results[0]
    // 候选限额不能挤掉正在使用的结果，也不能拆散其视频 / 尾帧等关联输出。
    // 先为采用的那次运行留位置，其余按新到旧填满，最终仍按原历史顺序展示。
    const priority = new Set<string>()
    if (chosen) {
      priority.add(chosen.id)
      for (const r of list) if (r.runId === chosen.runId) priority.add(r.id)
    }
    for (const r of list) priority.add(r.id)
    const keep = new Set([...priority].slice(0, MAX_RESULTS))
    // 固定剪辑引用的候选连同其关联输出必须留下：裁掉就断了返工与可追溯。
    if (opts.canvasId) {
      const fixed = fixedReferencedResultIds(doc.elements(), {
        canvasId: opts.canvasId,
        nodeId: id,
        results: list,
      })
      for (const resultId of fixed) {
        keep.add(resultId)
        for (const related of relatedOutputIds(list, resultId)) keep.add(related)
      }
    }
    insertResultsFront(container, results)
    m.set(RESULTS_RECORDED_KEY, true)
    // 超出限额的部分逐条删除。新加的候选插在最前，索引要往后挪。
    const keptIds = new Set(list.filter((r) => keep.has(r.id)).map((r) => r.id))
    const drop = list
      .map((r, index) => (keptIds.has(r.id) ? -1 : index))
      .filter((index) => index >= 0)
    deleteResultItems(container, drop)
    // 无显式采用或旧引用已无效时也钉住实际生效的结果，避免新候选抢占。
    //
    // 只有显式采用值真的变了才写：重复写同一个值会覆盖掉本地删除带来的
    // 采用变更（删除已采用的候选后 adopted 变 null，系统再写一次 null
    // 会把这次变更抹平，撤销也还原不回来）。
    const adopted = chosen?.id ?? null
    if (m.get('adopted') !== adopted) m.set('adopted', adopted)
  }, SYSTEM_ORIGIN)
}
