import type { ExternalRow } from '@plein/protocol'
import { useMemo, useState } from 'react'
import type { ReviewScope, SourceNavigation } from './NodeComparison'
import { reviewRows } from './ReviewList'

interface Selection {
  selected: string
  filter: string
  scope: ReviewScope
}
const initial: Selection = { selected: '', filter: '', scope: 'all' }

/** 差异列表与来源跳转共享筛选条件。手动选项变化或版本更新都结束旧的返回路径。 */
export function useCanvasReview(rows?: ExternalRow[]) {
  const [selection, setSelection] = useState(initial)
  const [navigation, setNavigation] = useState<SourceNavigation | null>(null)
  const { selected, scope, filter } = selection
  const visible = useMemo(() => reviewRows(rows ?? [], scope, filter), [rows, scope, filter])
  const row =
    visible.find((r) => r.rowId === selected) ??
    visible.find((r) => r.state !== 'synced') ??
    visible[0]

  function change(values: Partial<Selection>) {
    setNavigation(null)
    setSelection((current) => ({ ...current, ...values }))
  }

  function focus(next: ExternalRow[], from: Pick<ExternalRow, 'localId' | 'remoteId'>) {
    const match = next.find(
      (r) =>
        (r.localId && r.localId === from.localId) || (r.remoteId && r.remoteId === from.remoteId),
    )
    if (match)
      change({
        ...(!reviewRows([match], scope, filter).length && initial),
        selected: match.rowId,
      })
  }

  function inspectSource(source: ExternalRow, referenceKey: string, candidate: string) {
    if (!row || !source.remoteId) return
    const origin = {
      rowId: row.rowId,
      title: row.local?.title || row.remote?.title || '无标题',
      filter,
      scope,
      referenceKey,
      candidate,
    }
    setNavigation({ trail: [...(navigation?.trail ?? []), origin], focusKey: '' })
    const inView = visible.some((r) => r.rowId === source.rowId)
    setSelection({
      selected: source.rowId,
      scope: inView ? scope : 'all',
      filter: inView ? filter : source.remoteId,
    })
  }
  function returnFromSource() {
    const previous = navigation?.trail.at(-1)
    if (!navigation || !previous) return
    setNavigation({
      trail: navigation.trail.slice(0, -1),
      focusKey: previous.referenceKey,
      candidate: previous.candidate,
    })
    setSelection({ filter: previous.filter, scope: previous.scope, selected: previous.rowId })
  }

  return {
    visible,
    row,
    filter,
    scope,
    navigation,
    change,
    focus,
    inspectSource,
    returnFromSource,
    reset: () => change(initial),
    clearTrail: () => setNavigation(null),
  }
}
