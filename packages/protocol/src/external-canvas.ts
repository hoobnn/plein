import { z } from 'zod'

export const ExternalPlatform = z.enum(['jimeng-canvas', 'jimeng-novel', 'kling-canvas'])
export type ExternalPlatform = z.infer<typeof ExternalPlatform>
export const ExternalTarget = z.object({
  provider: ExternalPlatform,
  target: z.string().trim().min(1).max(2048),
})
export type ExternalTarget = z.infer<typeof ExternalTarget>
export const ExternalAction = z.enum([
  'pull',
  'push',
  'merge',
  'resolve',
  'merge-pull',
  'merge-push',
  'unlink',
  'reconcile',
])
export type ExternalAction = z.infer<typeof ExternalAction>
const side = z.enum(['local', 'remote']).optional()
const FieldSources = z.object({ title: side, text: side, position: side }).strict()
export type FieldSources = z.infer<typeof FieldSources>
export const externalFields = ['title', 'text', 'position'] as const
export const ExternalApply = ExternalTarget.extend({
  action: ExternalAction,
  rowId: z.string().min(1).max(4096),
  revision: z.string().length(64),
  /** For a pending create, the remote item explicitly selected by the user. */
  remoteId: z.string().min(1).max(2048).optional(),
  /** resolve must choose a side for exactly the fields marked conflict in the preview. */
  resolutions: FieldSources.optional(),
})
export type ExternalApply = z.infer<typeof ExternalApply>
export interface ExternalContent {
  title: string
  text: string
  position?: { x: number; y: number }
}
export type ExternalChanges = Partial<
  Record<keyof ExternalContent, 'local' | 'remote' | 'conflict'>
>

/** Disjoint edits survive in either direction. Only overlapping fields take the source value. */
export function directionalMerge(
  local: ExternalContent,
  remote: ExternalContent,
  changes: ExternalChanges,
  direction: 'pull' | 'push',
): ExternalContent {
  const fromRemote = (field: keyof ExternalContent) =>
    changes[field] === 'remote' || (changes[field] === 'conflict' && direction === 'pull')
  const position = fromRemote('position') ? remote.position : local.position
  return {
    title: fromRemote('title') ? remote.title : local.title,
    text: fromRemote('text') ? remote.text : local.text,
    ...(position ? { position } : {}),
  }
}

export function resolveConflicts(
  row: ExternalRow,
  choices: FieldSources = {},
): ExternalContent | undefined {
  if (!row.local || !row.remote || !row.changes) return
  const sources = { ...row.changes }
  for (const key of externalFields) {
    if (sources[key] === 'conflict') {
      if (!choices[key]) return
      sources[key] = choices[key]
    } else if (choices[key]) return
  }
  return directionalMerge(row.local, row.remote, sources, 'pull')
}
export type ExternalState =
  | 'remote-only'
  | 'local-only'
  | 'synced'
  | 'local-changed'
  | 'remote-changed'
  | 'mergeable'
  | 'conflict'
  | 'missing-local'
  | 'missing-remote'
  | 'pending'
export interface ExternalReference {
  label: string
  usage: string
  sourceId?: string
  mediaType?: 'text' | 'image' | 'video' | 'audio'
  /** Plein 原生节点的目标输入口，平台适配器无法映射时省略。 */
  targetPort?: string
}
export interface ExternalRow {
  references?: ExternalReference[]
  rowId: string
  revision: string
  kind: string
  state: ExternalState
  localId: string | null
  remoteId: string | null
  local: ExternalContent | null
  remote: ExternalContent | null
  merged?: ExternalContent
  changes?: ExternalChanges
  actions: ExternalAction[]
}
export interface ExternalPreview extends ExternalTarget {
  /** Verified remote space/project when a legacy binding still uses an unqualified ID. */
  resolvedTarget?: string
  rows: ExternalRow[]
}
export const EXTERNAL_IMPORT_LIMIT = 200
export const ExternalPullNew = ExternalTarget.extend({
  rows: z
    .array(z.object({ rowId: ExternalApply.shape.rowId, revision: ExternalApply.shape.revision }))
    .min(1)
    .max(EXTERNAL_IMPORT_LIMIT),
})
export type ExternalPullNew = z.infer<typeof ExternalPullNew>

export const ExternalSpaceId = z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/)
export interface ExternalSpace {
  id: string
  title: string
  current: boolean
}
export const ExternalSpacesRequest = z.object({ provider: ExternalPlatform }).strict()
export const ExternalProjectsRequest = ExternalSpacesRequest.extend({
  space: ExternalSpaceId.optional(),
})
