import { sha256 } from '../hash'
import { localCard } from './elements'
import {
  directionalMerge,
  externalFields,
  type ExternalAction,
  type ExternalChanges,
  type ExternalContent,
  type ExternalRow,
  type ExternalState,
  type ExternalTarget,
} from '@plein/protocol'
import type { CanvasElement } from '@plein/doc'
import type { RemoteItem } from './provider'
import type { Link } from './store'

const samePosition = (a: ExternalContent['position'], b: ExternalContent['position']) =>
  a?.x === b?.x && a?.y === b?.y
export const same = (a: ExternalContent, b: ExternalContent) =>
  a.title === b.title && a.text === b.text && samePosition(a.position, b.position)

function changedFields(base: ExternalContent, local: ExternalContent, remote: ExternalContent) {
  const changes: ExternalChanges = {}
  for (const field of externalFields) {
    // Position is a single drag, including when each side changed a different axis.
    const equal = (a: ExternalContent, b: ExternalContent) =>
      field === 'position' ? samePosition(a.position, b.position) : a[field] === b[field]
    if (!equal(local, remote))
      changes[field] = equal(local, base) ? 'remote' : equal(remote, base) ? 'local' : 'conflict'
  }
  return changes
}

/** Fields where the two sides independently converged have a new common ancestor. */
export function commonFields(
  base: ExternalContent,
  local: ExternalContent,
  remote: ExternalContent,
) {
  const position = samePosition(local.position, remote.position) ? local.position : base.position
  return {
    title: local.title === remote.title ? local.title : base.title,
    text: local.text === remote.text ? local.text : base.text,
    ...(position ? { position } : {}),
  }
}

function status(
  local: ExternalContent | null,
  remote: ExternalContent | null,
  link?: Link,
): ExternalState {
  if (!link) return remote ? 'remote-only' : 'local-only'
  if (!link.remoteId) return 'pending'
  if (!remote) return 'missing-remote'
  if (!local) return 'missing-local'
  if (same(local, remote)) return 'synced'
  if (same(link.baseline, remote)) return 'local-changed'
  if (same(link.baseline, local)) return 'remote-changed'
  return 'conflict'
}

export function makePlan(
  ref: ExternalTarget,
  canvasId: string,
  elements: Iterable<CanvasElement>,
  items: RemoteItem[],
  links: Link[],
  createKinds: readonly string[],
  canCreateAtPosition: boolean,
) {
  const locals = new Map([...elements].filter((e) => localCard(e)).map((e) => [e.id, e]))
  const remotes = new Map(items.map((r) => [r.id, r]))
  if (remotes.size !== items.length) throw new Error('平台返回了重复的节点，请刷新后重试')
  const rows: ExternalRow[] = []
  function add(element?: CanvasElement, item?: RemoteItem, link?: Link) {
    const position =
      !element?.parentId && (!!item?.fields.position || (!link && !item && canCreateAtPosition))
    const card = element && localCard(element, link?.baseline)
    const generated = link?.baseline.generatedLocal
    const local =
      element && card
        ? {
            title:
              generated?.title === (element.name ?? '')
                ? link!.baseline.title
                : (element.name ?? ''),
            text: generated?.text === card.text ? link!.baseline.text : card.text,
            ...(position ? { position: { x: element.x, y: element.y } } : {}),
          }
        : null
    const remote = item
      ? {
          title: item.fields.title,
          text: item.fields.text,
          ...(position && item.fields.position ? { position: item.fields.position } : {}),
        }
      : null
    if (!position && link?.baseline.position)
      link = { ...link, baseline: { title: link.baseline.title, text: link.baseline.text } }
    if (link && local && remote)
      link = { ...link, baseline: commonFields(link.baseline, local, remote) }
    let state = status(local, remote, link)
    const changes =
      link && local && remote && state !== 'synced'
        ? changedFields(link.baseline, local, remote)
        : undefined
    const merged =
      state === 'conflict' &&
      changes &&
      local &&
      remote &&
      item?.editable &&
      !element?.locked &&
      !Object.values(changes).includes('conflict')
        ? directionalMerge(local, remote, changes, 'pull')
        : undefined
    if (merged) state = 'mergeable'
    const actions: ExternalAction[] = []
    if (merged) actions.push('merge')
    if (state === 'conflict' && item?.editable && !element?.locked) actions.push('resolve')
    if ((state === 'conflict' || state === 'mergeable') && changes && local && remote) {
      if (!element?.locked && !same(local, directionalMerge(local, remote, changes, 'pull')))
        actions.push('merge-pull')
      if (item?.editable && !same(remote, directionalMerge(local, remote, changes, 'push')))
        actions.push('merge-push')
    }
    if (
      item &&
      !element?.locked &&
      [
        'remote-only',
        'remote-changed',
        'missing-local',
        'conflict',
        'mergeable',
        'local-changed',
      ].includes(state)
    )
      actions.push('pull')
    if (
      local &&
      ((item?.editable &&
        ['local-changed', 'remote-changed', 'mergeable', 'conflict'].includes(state)) ||
        (state === 'local-only' && card && createKinds.includes(card.kind)))
    )
      actions.push('push')
    if (state === 'pending' && local) actions.push('reconcile')
    if (link) actions.push('unlink')
    const localId = element?.id ?? link?.localId ?? null
    const remoteId = item?.id ?? link?.remoteId ?? null
    const rowId = localId ? 'local/' + localId : 'remote/' + remoteId
    const revision = sha256(
      JSON.stringify([
        canvasId,
        ref.provider,
        ref.target,
        rowId,
        remoteId,
        state,
        local,
        remote,
        state === 'synced' ? null : link?.baseline,
        link?.operationId,
        actions,
        item?.kind,
        !local ? item?.layout : undefined,
        !local ? item?.groupId : undefined,
        !local ? item?.audioMode : undefined,
        item?.referenceRevision ?? item?.references,
        item?.referencesIncomplete,
        card?.kind,
      ]),
    )
    rows.push({
      rowId,
      revision,
      localId,
      remoteId,
      state,
      ...(item?.references?.length ? { references: item.references } : {}),
      kind: item?.kind ?? card?.kind ?? 'text',
      local,
      remote,
      ...(merged ? { merged } : {}),
      ...(changes ? { changes } : {}),
      actions,
    })
  }
  for (const link of links) {
    const item = link.remoteId ? remotes.get(link.remoteId) : undefined
    add(locals.get(link.localId), item, link)
    locals.delete(link.localId)
    if (item) remotes.delete(item.id)
  }
  for (const remote of remotes.values()) add(undefined, remote)
  for (const el of locals.values()) if (createKinds.includes(localCard(el)!.kind)) add(el)
  return rows
}
