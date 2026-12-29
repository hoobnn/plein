import { sha256 } from '../hash'
import { existsSync } from 'node:fs'
import { referenceAssets, referenceMedia, mentionTargetsIn } from '@plein/capabilities'
import {
  type CanvasElement,
  type PleinDoc,
  removeEdges,
  inputEdges,
  setParams,
  updateElement,
} from '@plein/doc'
import {
  findMentions,
  sortMentionTargets,
  libraryKind,
  libraryReferenceImageIds,
  profileOf,
  sceneViewsOf,
  sceneViewAssets,
  voiceOf,
} from '@plein/nodes'
import {
  ApplyLibraryUpdates,
  ArchiveCharacterImage,
  SaveLibraryCard,
  type LibraryItem,
  type LibrarySyncField,
  type LibraryUpdates,
} from '@plein/protocol'
import { Hono } from 'hono'
import { boundReferenceTokens } from '@plein/plugin-sdk'
import { readCanvas } from '../media-index/references'
import { parseJsonBody } from '../http/validation'
import { z } from 'zod'
import type { AuthEnv } from '../auth'
import type { AssetStore } from '../assets/store'
import { listCanvases } from '../storage/canvases'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { archiveLibraryCard, LibraryArchiveConflict } from './archive'
import { LibrarySourceError, type LibraryStore } from './store'
import { archiveCharacterImage, CharacterImageConflict } from './character-image'
import { capturePanoramaView, PanoramaCaptureError } from './panorama'

const hash = (value: unknown) => sha256(JSON.stringify(value))
const fields: LibrarySyncField[] = [
  'name',
  'description',
  'voice',
  'profile',
  'sceneViews',
  'references',
]
export const libraryRevision = (item: LibraryItem) => hash(projection(item))
function projection(item: LibraryItem) {
  const kind = libraryKind(item.kind)!
  return {
    name: item.name,
    description: item.description,
    voice: kind.voice ? voiceOf({ voice: item.voice }) : null,
    profile: item.kind === 'character' ? profileOf(item.profile) : null,
    sceneViews: item.kind === 'scene' ? sceneViewsOf(item.sceneViews) : [],
    videoCompositionSource: kind.video ? (item.videoCompositionSource ?? null) : null,
    references: kind.video
      ? item.video
        ? [item.video]
        : []
      : libraryReferenceImageIds(kind, item.images),
  }
}
function actual(doc: PleinDoc, card: CanvasElement, item: LibraryItem) {
  return {
    name: card.name ?? '',
    description: String(card.params?.description ?? ''),
    voice: libraryKind(item.kind)?.voice ? voiceOf(card.params) : null,
    profile: item.kind === 'character' ? profileOf(card.params?.profile) : null,
    sceneViews: item.kind === 'scene' ? sceneViewsOf(card.params?.sceneViews) : [],
    references: referenceAssets(doc, card, libraryKind(item.kind)?.video ? 'video' : 'image'),
    videoCompositionSource: libraryKind(item.kind)?.video
      ? (referenceMedia(doc, card, 'video')[0]?.compositionSource ?? null)
      : null,
  }
}
const expected = (doc: PleinDoc, card: CanvasElement, item: LibraryItem) =>
  hash({
    value: actual(doc, card, item),
    pinned: card.params?.libraryPinned === true,
    revision: card.params?.libraryRevision ?? null,
  })
interface Deps {
  db: DB
  rooms: Rooms
  assets: AssetStore
  library: LibraryStore
}

/** Read and apply are deliberately separate: library edits never overwrite another canvas. */
export function librarySyncRoutes(deps: Deps) {
  return new Hono<AuthEnv>()
    .post('/api/library/:id/panorama-view', async (c) => {
      try {
        const saved = await capturePanoramaView(
          deps.assets,
          deps.library,
          c.var.principal.id,
          c.req.param('id'),
          await c.req.json().catch(() => null),
          c.req.raw.signal,
          () => c.var.principal.role !== 'viewer',
        )
        return c.json(saved)
      } catch (error) {
        if (error instanceof PanoramaCaptureError)
          return c.json({ error: 'panorama_capture', message: error.message }, error.status)
        if (c.req.raw.signal.aborted)
          return c.json({ error: 'cancelled', message: '截图已取消，未保存视角' }, 409)
        throw error
      }
    })
    .post('/api/library/:id/character-image', async (c) => {
      const owner = c.var.principal.id
      if (c.var.principal.role === 'viewer')
        return c.json({ error: 'forbidden', message: '只读成员不能归档角色图片' }, 403)
      const parsed = await parseJsonBody(c.req, ArchiveCharacterImage)
      if (!parsed.success)
        return c.json({ error: 'invalid', message: '角色图片归档参数不合法' }, 400)
      if (!listCanvases(deps.db, owner).some((canvas) => canvas.id === parsed.data.canvasId))
        return c.json({ error: 'not_found', message: '来源画布不存在' }, 404)
      if (!deps.library.get(owner, c.req.param('id')))
        return c.json({ error: 'not_found', message: '角色不存在' }, 404)
      try {
        const item = deps.rooms.withDoc(parsed.data.canvasId, (doc) =>
          archiveCharacterImage(
            doc,
            deps.assets,
            deps.library,
            owner,
            c.req.param('id'),
            parsed.data,
          ),
        )
        return c.json(item)
      } catch (error) {
        if (error instanceof CharacterImageConflict)
          return c.json({ error: 'conflict', message: error.message }, 409)
        throw error
      }
    })
    .post('/api/library/save-card', async (c) => {
      const owner = c.var.principal.id
      if (c.var.principal.role === 'viewer')
        return c.json({ error: 'forbidden', message: '只读成员不能存入资产库' }, 403)
      const payload = await c.req.json().catch(() => null)
      const input = SaveLibraryCard.safeParse(payload)
      if (!input.success) return c.json({ error: 'invalid', message: '存档参数不合法' }, 400)
      // Zod 会补 sceneViews: []；是否更新必须看原始请求，避免旧客户端清空已有视角。
      const rawSnapshot =
        payload && typeof payload === 'object' && 'snapshot' in payload
          ? payload.snapshot
          : undefined
      const updateSceneViews =
        !!rawSnapshot && typeof rawSnapshot === 'object' && Object.hasOwn(rawSnapshot, 'sceneViews')
      const source = listCanvases(deps.db, owner).find(
        (canvas) => canvas.id === input.data.canvasId,
      )
      if (!source) return c.json({ error: 'not_found', message: '来源画布不存在' }, 404)
      try {
        const saved = deps.rooms.withDoc(source.id, (doc) =>
          archiveLibraryCard(
            doc,
            input.data.nodeId,
            owner,
            source.projectId,
            deps.library,
            input.data.snapshot,
            input.data.expectedLibraryId,
            { updateSceneViews },
          ),
        )
        try {
          deps.rooms.get(source.id).flush()
        } catch {
          return c.json({ ...saved, persistence: 'pending' as const }, 202)
        }
        return c.json({ ...saved, persistence: 'saved' as const })
      } catch (error) {
        if (error instanceof LibraryArchiveConflict)
          return c.json({ error: 'conflict', message: error.message }, 409)
        if (error instanceof LibrarySourceError || error instanceof z.ZodError)
          return c.json(
            { error: 'invalid_source', message: '参考视频的动态合成来源无效或缺失' },
            422,
          )
        throw error
      }
    })
    .get('/api/library/:id/updates', (c) => {
      const owner = c.var.principal.id
      const item = deps.library.get(owner, c.req.param('id'))
      if (!item) return c.json({ error: 'not_found', message: '资产不存在' }, 404)
      const wanted = projection(item)
      const result: LibraryUpdates = { revision: libraryRevision(item), cards: [] }
      for (const canvas of listCanvases(deps.db, owner))
        readCanvas(deps.db, deps.rooms, canvas.id, (doc) => {
          for (const card of doc.elements()) {
            if (
              card.params?.libraryId !== item.id ||
              card.nodeType !== libraryKind(item.kind)?.nodeType
            )
              continue
            const value = actual(doc, card, item)
            result.cards.push({
              canvasId: canvas.id,
              canvasTitle: canvas.title,
              nodeId: card.id,
              name: card.name ?? item.name,
              expected: expected(doc, card, item),
              pinned: card.params.libraryPinned === true,
              revision:
                typeof card.params.libraryRevision === 'string'
                  ? card.params.libraryRevision
                  : null,
              changes: fields
                .filter(
                  (field) =>
                    hash(value[field]) !== hash(wanted[field]) ||
                    (field === 'references' &&
                      hash(value.videoCompositionSource) !== hash(wanted.videoCompositionSource)),
                )
                .map((field) => ({ field, before: value[field], after: wanted[field] })),
            })
          }
        })
      return c.json(result)
    })
    .post('/api/library/:id/updates', async (c) => {
      const owner = c.var.principal.id
      if (c.var.principal.role === 'viewer')
        return c.json({ error: 'forbidden', message: '只读成员不能同步资产' }, 403)
      const input = await parseJsonBody(c.req, ApplyLibraryUpdates)
      if (!input.success) return c.json({ error: 'invalid', message: '同步参数不合法' }, 400)
      const item = deps.library.get(owner, c.req.param('id'))
      if (!item) return c.json({ error: 'not_found', message: '资产不存在' }, 404)
      if (libraryRevision(item) !== input.data.revision)
        return c.json({ error: 'conflict', message: '资产又有更新，请重新查看差异' }, 409)
      const owned = new Set(listCanvases(deps.db, owner).map((x) => x.id))
      const seen = new Set<string>()
      // Validate every target synchronously before writing any canvas. No await between check and write.
      for (const t of input.data.targets) {
        const key = `${t.canvasId}:${t.nodeId}`
        if (!owned.has(t.canvasId) || seen.has(key))
          return c.json({ error: 'invalid', message: '画布不存在或目标重复' }, 400)
        seen.add(key)
        const ok = deps.rooms.withDoc(t.canvasId, (doc) => {
          const card = doc.get(t.nodeId)
          return (
            card?.params?.libraryId === item.id &&
            card.nodeType === libraryKind(item.kind)?.nodeType &&
            !(t.mode === 'update' && card.params.libraryPinned === true) &&
            expected(doc, card, item) === t.expected
          )
        })
        if (!ok)
          return c.json(
            { error: 'conflict', message: '画布卡片已变化或已固定版本，请刷新差异并先解除固定' },
            409,
          )
      }
      const wanted = projection(item)
      const selected = (field: LibrarySyncField) =>
        input.data.targets.some(
          (t) => t.mode === 'update' && (!t.fields || t.fields.includes(field)),
        )
      const imageExists = (id: string, kind: 'image' | 'video' = 'image') => {
        const asset = deps.assets.get(owner, id)
        return asset?.kind === kind && existsSync(deps.assets.originalPath(id))
      }
      if (selected('references')) {
        try {
          deps.library.assertVideoSource(owner, item.video, item.videoCompositionSource)
        } catch {
          return c.json(
            { error: 'invalid_source', message: '参考视频的动态合成来源无效或缺失' },
            422,
          )
        }
      }
      const profileImages = wanted.profile
        ? [
            ...wanted.profile.periods.flatMap((period) => [
              ...period.images,
              ...period.outfits.flatMap((outfit) => outfit.images),
            ]),
            ...wanted.profile.expressions.flatMap((expression) => expression.images),
          ]
        : []
      if (
        (selected('references') &&
          wanted.references.some(
            (id) => !imageExists(id, item.kind === 'effect' ? 'video' : 'image'),
          )) ||
        (selected('profile') && profileImages.some((id) => !imageExists(id))) ||
        (selected('sceneViews') &&
          sceneViewAssets(wanted.sceneViews).some((id) => !imageExists(id)))
      )
        return c.json(
          {
            error: 'missing_asset',
            message: '新版参考素材缺失、类型不符或不属于当前用户，请先修复资产',
          },
          422,
        )
      const groups = new Map<string, typeof input.data.targets>()
      for (const target of input.data.targets) {
        const group = groups.get(target.canvasId) ?? []
        group.push(target)
        groups.set(target.canvasId, group)
      }
      // 改名影响旧名和新名两组的序号。先按原 ID 计算整批替换，不能让中间态参与解析。
      const plans = new Map<string, RenamePlan>()
      for (const [canvasId, group] of groups) {
        const ids = group
          .filter((t) => t.mode === 'update' && (t.fields ?? fields).includes('name'))
          .map((t) => t.nodeId)
        if (!ids.length) continue
        const plan = deps.rooms.withDoc(canvasId, (doc) => planRename(doc, ids, wanted.name))
        if (!plan)
          return c.json(
            { error: 'conflict', message: '同步后的名称会使已有引用指向其他素材，请调整名称' },
            409,
          )
        plans.set(canvasId, plan)
      }
      for (const [canvasId, group] of groups)
        deps.rooms.withDoc(canvasId, (doc) => {
          doc.ydoc.transact(() => {
            plans.get(canvasId)?.(doc)
            for (const t of group) {
              const card = doc.get(t.nodeId)!
              if (t.mode !== 'update') {
                setParams(doc, card.id, { libraryPinned: t.mode === 'keep' })
                continue
              }
              const selected = new Set(t.fields ?? fields)
              const params: Record<string, unknown> = {
                libraryRevision: input.data.revision,
                libraryPinned: false,
              }
              for (const field of ['description', 'voice', 'profile', 'sceneViews'] as const)
                if (selected.has(field)) params[field] = wanted[field]
              if (selected.has('references')) {
                removeEdges(
                  doc,
                  inputEdges(doc, card.id, 'references').map((x) => x.id),
                )
                // Disconnect old edges only; the original media elements and candidate history remain.
                const refs = wanted.references
                  .map((id) => deps.assets.get(owner, id)!)
                  .map((a) => ({
                    assetId: a.id,
                    ...(a.kind === 'video' && item.videoCompositionSource
                      ? { compositionSource: item.videoCompositionSource }
                      : {}),
                    kind: a.kind as 'image' | 'video',
                    width: a.width,
                    height: a.height,
                    name: a.name,
                  }))
                addReferences(doc, card, refs)
              }
              setParams(doc, card.id, params)
            }
          }, doc.origin)
          doc.flush()
        })
      const pendingCanvases: string[] = []
      for (const canvasId of groups.keys()) {
        try {
          deps.rooms.get(canvasId).flush()
        } catch {
          pendingCanvases.push(canvasId)
        }
      }
      return c.json(
        {
          updated: input.data.targets.length,
          persistence: pendingCanvases.length ? ('pending' as const) : ('saved' as const),
          pendingCanvases,
        },
        pendingCanvases.length ? 202 : 200,
      )
    })
}

import { connect, createElement, findFreeSpot } from '@plein/doc'
import { type CardRef, REF_W, REF_COL_GAP, refsHeight } from '@plein/capabilities'
function addReferences(doc: PleinDoc, card: CanvasElement, refs: CardRef[]) {
  const rect = doc.worldRect(card.id)!
  const spot = findFreeSpot(
    doc,
    {
      x: rect.x - REF_COL_GAP - REF_W,
      y: rect.y + rect.h / 2 - refsHeight(refs) / 2,
      w: REF_W,
      h: refsHeight(refs),
    },
    { direction: 'down' },
  )
  let y = spot.y
  for (const ref of refs) {
    const h = Math.round(
      REF_W *
        (ref.width && ref.height ? ref.height / ref.width : ref.kind === 'video' ? 9 / 16 : 1),
    )
    const id = createElement(doc, {
      kind: ref.kind,
      assetId: ref.assetId,
      ...(ref.compositionSource ? { params: { compositionSource: ref.compositionSource } } : {}),
      name: ref.name,
      x: spot.x,
      y: Math.round(y),
      w: REF_W,
      h,
    })
    connect(doc, [id, ref.kind], [card.id, 'references'])
    y += h + 24
  }
}

type RenamePlan = (doc: PleinDoc) => void

/** 只替换文本中的名称和序号，保留档案、视角后缀以及显式绑定的别名。 */
function planRename(doc: PleinDoc, ids: string[], name: string): RenamePlan | null {
  const changed = new Set(ids.filter((id) => doc.get(id)?.name !== name))
  if (!changed.size) return () => {}
  const before = mentionTargetsIn(doc)
  const after = before.map((t) => (changed.has(t.id) ? { ...t, name } : t))
  // 之前留空的卡片不在目标表里，补名后也会改变同名组的序号。
  const named = new Set(before.map((t) => t.id))
  for (const id of changed) if (!named.has(id)) after.push({ id, name })
  const names = new Map<string, string[]>()
  for (const t of sortMentionTargets(after)) {
    const peers = names.get(t.name) ?? []
    peers.push(t.id)
    names.set(t.name, peers)
  }
  const patches: RenamePlan[] = []
  for (const el of doc.elements()) {
    const values = Object.entries(el.params ?? {})
    if (el.kind === 'markdown' && el.text) values.push(['', el.text])
    for (const [key, text] of values) {
      if (typeof text !== 'string' || !text.includes('@')) continue
      const bound = boundReferenceTokens(text, el.params)
      const mentions = findMentions(text, before).filter(
        (m) => m.id && !bound.some((t) => t.start <= m.start && m.start < t.end),
      )
      if (!mentions.length) continue
      const edits = mentions.map((m) => {
        const newName = changed.has(m.id!) ? name : m.name
        const peers = names.get(newName)!
        const ordinal = peers.indexOf(m.id!) + 1
        const suffix = m.start + 1 + m.name.length
        const end = suffix + (text.slice(suffix).match(/^#\d{1,3}/)?.[0].length ?? 0)
        const numbered = peers.length > 1 || (newName === m.name && m.index !== undefined)
        const token =
          newName === m.name && (!numbered || m.index === ordinal)
            ? text.slice(m.start, end)
            : '@' + newName + (numbered ? '#' + ordinal : '')
        return { start: m.start, end, token, id: m.id, numbered }
      })
      // 最长名称优先匹配可能吞掉正文中的相邻汉字，必要时给唯一项也补 #1。
      const rewrite = () => {
        let value = '',
          offset = 0
        const positions = new Map<number, (typeof edits)[number]>()
        for (const edit of edits) {
          value += text.slice(offset, edit.start)
          positions.set(value.length, edit)
          value += edit.token
          offset = edit.end
        }
        value += text.slice(offset)
        for (const m of findMentions(value, after))
          if (m.id && m.id === positions.get(m.start)?.id) positions.delete(m.start)
        return { value, unresolved: positions }
      }
      let result = rewrite()
      if (result.unresolved.size) {
        for (const edit of result.unresolved.values()) {
          if (edit.numbered) return null
          edit.token += '#1'
        }
        result = rewrite()
        if (result.unresolved.size) return null
      }
      if (text === result.value) continue
      if (key) patches.push((target) => setParams(target, el.id, { [key]: result.value }))
      else
        patches.push((target) => {
          const ytext = target.getText(el.id)!
          for (const edit of edits.toReversed()) {
            if (edit.token === text.slice(edit.start, edit.end)) continue
            ytext.delete(edit.start, edit.end - edit.start)
            ytext.insert(edit.start, edit.token)
          }
        })
    }
  }
  return (target) => {
    for (const id of changed) updateElement(target, id, { name })
    for (const patch of patches) patch(target)
  }
}
