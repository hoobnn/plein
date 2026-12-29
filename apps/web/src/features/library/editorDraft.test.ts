import { libraryKind, OFFICIAL_LIBRARY } from '@plein/nodes'
import { expect, it } from 'vite-plus/test'
import {
  acknowledgedItem,
  createdEditing,
  draftOf,
  editorKeyOf,
  patchOf,
  type Editing,
} from './editorDraft'
import type { LibraryItem } from '@plein/protocol'

it('保存中继续输入不把未看见的新图片当作已编辑，并保留图片与封面冲突基线', () => {
  const opened: LibraryItem = {
    id: 'lib_1',
    kind: 'character',
    projectId: null,
    name: '小夏',
    description: '',
    images: [],
    tags: {},
    voice: null,
    video: null,
    models: [],
    profile: null,
    usedAt: null,
    favorite: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const submitted = { name: '林夏', images: opened.images }
  const patch = patchOf(opened, { name: opened.name, images: opened.images }, submitted)!
  const saved = { ...opened, name: '林夏', images: [{ slot: 'portrait', assetId: 'a'.repeat(64) }] }
  const base = acknowledgedItem(opened, saved, patch)
  expect(patchOf(base, base, { ...submitted, name: '林夏二' })).toEqual({
    name: '林夏二',
    expected: { name: '林夏' },
  })
  const images = [{ slot: 'portrait', assetId: 'b'.repeat(64) }]
  expect(patchOf(base, base, { ...submitted, images })).toEqual({
    images,
    expected: { images: [], coverAssetId: null },
  })
})

it('新建和官方复制接手 ID 时保持编辑实例，之后更新 ID 不再次重挂载', () => {
  for (const previous of [
    { type: 'new' },
    { type: 'official', item: OFFICIAL_LIBRARY[0]! },
  ] satisfies Editing[]) {
    const next = createdEditing(previous, 'lib_1')
    expect(editorKeyOf('style', next)).toBe(editorKeyOf('style', previous))
    expect(createdEditing(next, 'lib_1')).toEqual(next)
    expect(editorKeyOf('scene', next)).not.toBe(editorKeyOf('style', next))
  }
})
it('直接进入不同条目或类别时使用独立实例', () => {
  const first = editorKeyOf('prop', { type: 'item', id: 'a' })
  expect(editorKeyOf('prop', { type: 'item', id: 'b' })).not.toBe(first)
  expect(editorKeyOf('scene', { type: 'item', id: 'a' })).not.toBe(first)
})
it('图片种子初始化保留参考素材并去掉文件扩展名，归属沿用资产类型规则', () => {
  const image = 'a'.repeat(64)
  const seed = { name: '角色.png', images: [image], videos: [] }
  const character = draftOf(libraryKind('character')!, undefined, undefined, 'pj_1', seed)
  expect(character.name).toBe('角色')
  expect(character.images).toContainEqual({ slot: 'full_body', assetId: image })
  expect(character.inProject).toBe(true)
  expect(draftOf(libraryKind('style')!, undefined, undefined, 'pj_1', seed).inProject).toBe(false)
})
it('官方复制按原名称设定和标签初始化，修改草稿标签不改变官方条目', () => {
  const official = OFFICIAL_LIBRARY.find((item) => item.kind === 'style')!
  const draft = draftOf(libraryKind('style')!, undefined, official, 'pj_1')
  expect(draft).toMatchObject({
    name: official.name,
    description: official.description,
    tags: official.tags,
  })
  draft.tags.test = 'draft only'
  expect(official.tags.test).toBeUndefined()
})

it('视频草稿的明确源版本随画布种子和库条目保留', () => {
  const source = {
    version: 1 as const,
    bundleAssetId: 'a'.repeat(64),
    manifestAssetId: 'b'.repeat(64),
    dependencyAssetIds: [],
    rendererIdentity: 'hyperframes:seed',
  }
  const draft = draftOf(libraryKind('effect')!, undefined, undefined, null, {
    images: [],
    videos: ['c'.repeat(64)],
    videoCompositionSource: source,
  })
  expect(draft.videoCompositionSource).toEqual(source)
})
