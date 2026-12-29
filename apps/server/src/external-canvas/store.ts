import { and, eq } from 'drizzle-orm'
import type { Conn } from '../storage/db'
import { externalCanvasLinks as table } from '../storage/schema'
import type { ExternalTarget, ExternalContent } from '@plein/protocol'

/** A generated prompt may include upstream text absent from the editable node. */
export interface LinkBaseline extends ExternalContent {
  generatedLocal?: Partial<Pick<ExternalContent, 'title' | 'text'>>
}
export type Link = typeof table.$inferInsert & { baseline: LinkBaseline }

/** Preserve the other field's original local representation across a one-field edit. */
export function nextLinkBaseline(next: ExternalContent, previous?: LinkBaseline): LinkBaseline {
  if (!previous) return next
  const { title, text, position: _position, generatedLocal, ...metadata } = previous
  const local = {
    ...(title === next.title && generatedLocal?.title !== undefined
      ? { title: generatedLocal.title }
      : {}),
    ...(text === next.text && generatedLocal?.text !== undefined
      ? { text: generatedLocal.text }
      : {}),
  }
  return { ...metadata, ...next, ...(Object.keys(local).length ? { generatedLocal: local } : {}) }
}

/** A remote rename must not copy upstream text into the raw prompt a second time. */
export function adoptGeneratedFields(fields: ExternalContent, previous?: LinkBaseline) {
  const local = previous?.generatedLocal
  if (!local) return fields
  return {
    ...fields,
    title: previous.title === fields.title ? (local.title ?? fields.title) : fields.title,
    text: previous.text === fields.text ? (local.text ?? fields.text) : fields.text,
  }
}

export function linkStore(db: Conn, canvasId: string) {
  const scope = (ref: ExternalTarget) =>
    and(
      eq(table.canvasId, canvasId),
      eq(table.provider, ref.provider),
      eq(table.target, ref.target),
    )
  return {
    targets: () =>
      db
        .selectDistinct({ provider: table.provider, target: table.target })
        .from(table)
        .where(eq(table.canvasId, canvasId))
        .all(),
    list: (ref: ExternalTarget): (typeof table.$inferSelect & { baseline: LinkBaseline })[] =>
      db
        .select()
        .from(table)
        .where(scope(ref))
        .all()
        .map((link) =>
          link.provider === 'jimeng-novel' && link.remoteId?.startsWith('run:')
            ? { ...link, remoteId: null }
            : link,
        ),
    save: (link: Link) =>
      db
        .insert(table)
        .values(link)
        .onConflictDoUpdate({
          target: [table.canvasId, table.provider, table.target, table.localId],
          set: {
            remoteId: link.remoteId ?? null,
            operationId: link.operationId,
            baseline: link.baseline,
          },
        })
        .run(),
    updateBaseline: (ref: ExternalTarget, localId: string, baseline: ExternalContent) =>
      db
        .update(table)
        .set({ baseline })
        .where(and(scope(ref), eq(table.localId, localId)))
        .run(),
    forget: (ref: ExternalTarget, localId: string) =>
      db
        .delete(table)
        .where(and(scope(ref), eq(table.localId, localId)))
        .run(),
  }
}
