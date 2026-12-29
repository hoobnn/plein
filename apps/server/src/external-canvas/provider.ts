import type { ExternalContent, ExternalReference, ExternalSpace } from '@plein/protocol'

export type SyncFields = ExternalContent
export interface RemoteLayout {
  x: number
  y: number
  width?: number
  height?: number
  zIndex?: number
}

export interface RemoteGroup {
  id: string
  title: string
  members: string[]
  layout?: RemoteLayout
}

/** 适配器投影出的 Plein 原生结构。字段只用于导入与远端刷新，仍由平台适配器负责生成。 */
export type RemoteNative =
  | {
      type: 'subject'
      params: {
        description: string
        subjectType?: 'unknown' | 'character' | 'scene' | 'prop' | 'style'
        externalSummary?: string
      }
    }
  | {
      type: 'sequence'
      params: {
        clips?: Array<{ source: string; in?: number }>
        externalTracks: Array<{ kind: string; sources: string[]; truncated?: boolean }>
        externalSummary: string
      }
    }

export interface RemoteItem {
  id: string
  kind: string
  audioMode?: 'tts' | 'music'
  fields: SyncFields
  referenceRevision?: string
  references?: ExternalReference[]
  referencesIncomplete?: boolean
  layout?: RemoteLayout
  groupId?: string
  operationId?: string
  editable: boolean
  native?: RemoteNative
}

/** A save here must never start generation. Target is a canonical project ID. */
export interface CanvasProvider {
  resolveTarget?(target: string): Promise<string>
  validateCreate?(fields: SyncFields, kind: string): void | Promise<void>
  canCreateAtPosition?(): Promise<boolean>
  createKinds?: readonly string[]
  createdId?(operationId: string): string
  spaces?(): Promise<ExternalSpace[]>
  projects?(space?: string): Promise<{ id: string; title: string }[]>
  read?(target: string, id: string): Promise<RemoteItem>
  list(target: string): Promise<RemoteItem[]>
  importGroups?(target: string, items: RemoteItem[]): Promise<RemoteGroup[]>
  update(target: string, item: RemoteItem, fields: SyncFields): Promise<void>
  create?(target: string, fields: SyncFields, operationId: string, kind?: string): Promise<string>
}
