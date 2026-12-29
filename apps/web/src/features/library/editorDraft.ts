import {
  type CharacterProfile,
  type LibraryKindSpec,
  type OfficialLibraryItem,
  normalizeLibraryImages,
  profileOf,
  sceneViewsOf,
  type SceneView,
  slotImages,
} from '@plein/nodes'
import type { CompositionSourceRef } from '@plein/plugin-sdk'
import type { LibraryImage, LibraryItem, UpdateLibraryItem } from '@plein/protocol'
import type { LibrarySeed } from './store'

export type Editing =
  | { type: 'item'; id: string; editorKey?: string }
  | { type: 'official'; item: OfficialLibraryItem }
  | { type: 'new'; seed?: LibrarySeed }

export interface Draft {
  name: string
  description: string
  tags: Record<string, string>
  voice: { provider: string; voiceId: string }
  images: LibraryImage[]
  video: string | null
  videoCompositionSource?: CompositionSourceRef | null
  models: string
  profile: CharacterProfile
  sceneViews: SceneView[]
  /** 是否保留项目归属 */
  inProject: boolean
  /** 已有条目的来源；null 表示选择当前项目，避免保存应答改变草稿的目标。 */
  projectTarget: string | null
}

export function draftOf(
  kind: LibraryKindSpec,
  item: LibraryItem | undefined,
  official: OfficialLibraryItem | undefined,
  projectId: string | null,
  seed?: LibrarySeed,
): Draft {
  return {
    name: item?.name ?? official?.name ?? seed?.name?.replace(/\.[a-z0-9]{2,5}$/i, '') ?? '',
    description: item?.description ?? official?.description ?? '',
    tags: { ...(item?.tags ?? official?.tags) },
    voice: item?.voice ?? { provider: '', voiceId: '' },
    images: normalizeLibraryImages(
      kind,
      item?.images ?? (seed ? slotImages(kind, seed.images) : []),
    ),
    video: item?.video ?? (kind.video ? (seed?.videos[0] ?? null) : null),
    videoCompositionSource: item?.videoCompositionSource ?? seed?.videoCompositionSource,
    models: (item?.models ?? official?.models ?? []).join('，'),
    profile: profileOf(item?.profile),
    sceneViews: sceneViewsOf(item?.sceneViews),
    // 新建的角色 / 场景 / 道具默认归到当前项目；风格、特效默认全局
    inProject: item ? item.projectId !== null : !!projectId && !kind.video && kind.id !== 'style',
    projectTarget: item?.projectId ?? null,
  }
}

type Changes = NonNullable<UpdateLibraryItem['expected']>

/** 比较归一后的草稿，服务端则以打开时的实际字段值检查冲突。 */
export function patchOf(
  opened: LibraryItem,
  initial: Changes,
  submitted: Changes,
): UpdateLibraryItem | null {
  const keys = (Object.keys(submitted) as (keyof Changes)[]).filter(
    (key) => JSON.stringify(initial[key]) !== JSON.stringify(submitted[key]),
  )
  if (!keys.length) return null
  const expected = new Set(keys)
  // 更换图片可能清除独立封面；视频与可编辑来源必须成对保存。
  if (expected.has('images')) expected.add('coverAssetId')
  if (expected.has('video') || expected.has('videoCompositionSource')) {
    expected.add('video')
    expected.add('videoCompositionSource')
    if (!keys.includes('videoCompositionSource')) keys.push('videoCompositionSource')
  }
  return {
    ...Object.fromEntries(keys.map((key) => [key, submitted[key]])),
    expected: Object.fromEntries([...expected].map((key) => [key, opened[key] ?? null])),
  }
}

/** 等待保存时继续输入会保留整份草稿。此时只移动已确认字段的基线，避免下次保存覆盖其他窗口的更新。 */
export function acknowledgedItem(
  opened: LibraryItem,
  saved: LibraryItem,
  patch: UpdateLibraryItem,
) {
  const keys = Object.keys(patch.expected ?? {}) as (keyof Changes)[]
  return { ...opened, ...Object.fromEntries(keys.map((key) => [key, saved[key]])) }
}

/** 创建成功只接手服务端 ID，保留原编辑实例。 */
function sessionKeyOf(editing: Editing) {
  return editing.type === 'item' ? (editing.editorKey ?? editing.id) : editing.type
}
export function editorKeyOf(kind: string, editing: Editing) {
  return `${kind}:${sessionKeyOf(editing)}`
}
export function createdEditing(previous: Editing, id: string): Editing {
  return { type: 'item', id, editorKey: sessionKeyOf(previous) }
}
