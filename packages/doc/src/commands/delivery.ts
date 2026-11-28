import { updateElement } from '../commands'
import type { PleinDoc } from '../doc'
import { validDeliveryNote, type DeliveryNote } from '../domain/delivery'
import { assertWritable } from './write'

/** 反馈操作只改指定的导出版本；重新确认必须在该版本全部意见解决之后。 */
export function editDelivery(
  doc: PleinDoc,
  elementId: string,
  deliveryId: string,
  change: { notes?: DeliveryNote[]; confirm?: boolean },
): boolean {
  assertWritable(doc)
  const el = doc.get(elementId)
  const record = el?.deliveries?.find((r) => r.id === deliveryId)
  if (!record || record.historical) return false
  const notes = change.notes ?? record.notes
  if (notes.some((n) => !validDeliveryNote(n, record.duration))) return false
  if (change.confirm && notes.some((n) => !n.resolved)) return false
  const next = { ...record, notes: notes.map((n) => ({ ...n })) }
  if (change.notes || change.confirm === false) delete next.confirmedAt
  if (change.confirm) next.confirmedAt = Date.now()
  doc.undo.stopCapturing()
  updateElement(doc, elementId, {
    deliveries: el!.deliveries!.map((r) => (r.id === deliveryId ? next : r)),
  })
  doc.undo.stopCapturing()
  return true
}
