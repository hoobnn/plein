import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ExternalMediaImport,
  ExternalMediaImportBatch,
  type ExternalMediaBatchReceipt,
  type ExternalTarget as Target,
  ExternalMediaReplace,
  ExternalMediaPublish,
  ExternalMediaLookup,
  ExternalTarget,
  EXTERNAL_MEDIA_BATCH_LIMIT,
  type ExternalPlatform,
  type RemoteMedia,
  canvasChannels,
} from '@plein/protocol'
import { Hono } from 'hono'
import { parseJsonBody } from '../http/validation'
import { z } from 'zod'
import type { AuthEnv } from '../auth'
import type { AssetStore } from '../assets/store'
import { ownsCanvas } from '../storage/canvases'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { mediaExportStore, uploadReceipt, uploadReceipts } from './media-export-store'
import { canonicalTarget } from './targets'
import { ProjectQueue } from './project-queue'
import { ingestMedia, localSource, validateFile, uploadLimit } from './media-files'
import {
  type MediaIdentity,
  mediaKey,
  mediaLocation,
  placeMedia,
  SelectionChanged,
} from './media-placement'
import type { ExternalMediaProvider } from './media-provider'
import { linkStore } from './store'

const stale = () => new SelectionChanged('所选素材已变更，请重新载入版本列表。')

const mediaExtension = { image: 'png', audio: 'mp3', video: 'mp4' } as const

export function externalMediaRoutes(
  db: DB,
  rooms: Rooms,
  assets: AssetStore,
  maxSize: number,
  providers: Partial<Record<ExternalPlatform, ExternalMediaProvider>>,
  queue = new ProjectQueue(),
) {
  const list = queue.reader<{ target: string; items: RemoteMedia[] }>()
  const base = '/api/canvases/:canvas/external/media' as const
  const app = new Hono<AuthEnv>()
  app.use(`${base}/*`, async (c, next) => {
    if (!ownsCanvas(db, c.var.principal.id, c.req.param('canvas')!))
      return c.json({ error: 'not_found', message: '画布不存在' }, 404)
    await next()
  })
  app.onError((err, c) => {
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
    const stale = err instanceof SelectionChanged
    const message =
      err instanceof z.ZodError || err instanceof SyntaxError
        ? '线上画布回执格式不兼容，请检查版本。'
        : err.message
    return c.json({ error: stale ? 'changed' : 'external_media_error', message }, stale ? 409 : 422)
  })
  app.post(`${base}/list`, async (c) => {
    const ref = await parseJsonBody(
      c.req,
      ExternalTarget.extend({
        includeTarget: z.boolean().optional(),
        nodeIds: z
          .array(z.string().min(1).max(2048))
          .min(1)
          .max(EXTERNAL_MEDIA_BATCH_LIMIT)
          .optional(),
      }),
    )
    if (!ref.success) return c.json({ error: 'invalid', message: '项目 ID 无效' }, 400)
    const provider = providers[ref.data.provider]
    const target = canonicalTarget(ref.data)
    if (!provider) return c.json(ref.data.includeTarget ? { target: target.target, items: [] } : [])
    const ids = ref.data.nodeIds && new Set(ref.data.nodeIds)
    const read = async () => {
      const resolved = (await provider.resolveTarget?.(target.target)) ?? target.target
      const items = await (ids && provider.readImportMedia
        ? provider.readImportMedia(resolved, [...ids])
        : provider.listMedia(resolved))
      return { target: resolved, items: ids ? items.filter((item) => ids.has(item.nodeId)) : items }
    }
    // A node-scoped query must not share a result with a project-wide query.
    const result = ids
      ? await queue.run(target, read)
      : await list(c.req.param('canvas'), target, read)
    return c.json(ref.data.includeTarget ? result : result.items)
  })
  app.post(`${base}/receipts`, async (c) => {
    const req = await parseJsonBody(c.req, ExternalMediaLookup)
    if (!req.success) return c.json({ error: 'invalid', message: '素材 ID 无效。' }, 400)
    return c.json(uploadReceipts(db, c.req.param('canvas'), req.data.localAssetId))
  })
  for (const action of ['upload', 'publish'] as const)
    app.post(`${base}/${action}`, async (c) => {
      const req = await parseJsonBody(c.req, ExternalMediaPublish)
      if (!req.success)
        return c.json({ error: 'invalid', message: '请选择要导出的 Plein 素材。' }, 400)
      const ref = canonicalTarget(req.data)
      const provider = providers[ref.provider]
      const publish = provider?.publish
      const upload = provider?.upload
      if (
        action === 'upload' &&
        canvasChannels[ref.provider].upload === 'space' &&
        !ref.target.includes('/')
      )
        return c.json({ error: 'invalid', message: '请先确认空间及项目。' }, 400)
      if (!provider || !(action === 'upload' ? upload : publish))
        return c.json({ error: 'unsupported', message: '此渠道未提供素材发布接口。' }, 422)
      const canvas = c.req.param('canvas'),
        owner = c.var.principal.id
      const signal = c.req.raw.signal
      return queue.run(
        ref,
        async () => {
          const target = (await provider.resolveTarget?.(ref.target)) ?? ref.target
          signal.throwIfAborted()
          if (req.data.expectTarget !== undefined && target !== req.data.expectTarget) throw stale()
          if (action === 'upload' && target !== ref.target)
            throw new SelectionChanged('目标项目或空间已变化，请重新选择。')
          return await assets.activity.run(async () => {
            const dir = await assets.tempDir('external-export-')
            try {
              const source = await localSource(
                assets,
                owner,
                req.data.localAssetId,
                dir,
                uploadLimit(provider, maxSize),
              )
              if (
                !ownsCanvas(db, owner, canvas) ||
                rooms.wasDropped(canvas) ||
                rooms.withDoc(canvas, (doc) => doc.readOnly)
              )
                throw new SelectionChanged('Plein 画布已变更，请刷新。')
              const store = mediaExportStore(db, {
                ...ref,
                target,
                canvasId: canvas,
                localAssetId: req.data.localAssetId,
              })
              signal.throwIfAborted()
              const intent = store.begin()
              // Once a write has returned an identity, persist it even if the
              // caller disconnected. It will be verified on the next attempt.
              let uploaded = intent.remoteAssetId
              const recordUpload = (assetId: string) => {
                if (uploaded && uploaded !== assetId)
                  throw new SelectionChanged('上传资源身份已变化，请核对线上素材。')
                store.recordUpload(intent.operationId, assetId)
                uploaded = assetId
              }
              if (action === 'upload' && upload) {
                const assetId = await upload(target, source, intent.operationId, signal)
                recordUpload(assetId)
                return c.json(
                  uploadReceipt({ provider: ref.provider, target }, assetId, intent.remoteNodeId),
                )
              }
              if (!publish) throw new Error('此渠道未提供素材发布接口。')
              const result = await publish(
                target,
                source,
                intent.operationId,
                !!intent.remoteNodeId,
                signal,
                recordUpload,
              )
              if (
                (intent.remoteNodeId && intent.remoteNodeId !== result.nodeId) ||
                (uploaded && uploaded !== result.assetId)
              )
                throw new SelectionChanged('已验证的发布身份发生变化，请核对线上项目。')
              store.confirm(intent.operationId, result)
              return c.json(result)
            } finally {
              await rm(dir, { recursive: true, force: true })
            }
          })
        },
        signal,
      )
    })
  function sourceLinks(canvas: string, ref: Target, target: string) {
    const store = linkStore(db, canvas)
    const links = new Map<string, string>()
    for (const link of store.list(ref)) if (link.remoteId) links.set(link.remoteId, link.localId)
    if (target !== ref.target)
      for (const link of store.list({ ...ref, target }))
        if (link.remoteId) links.set(link.remoteId, link.localId)
    return links
  }

  function assertWritable(owner: string, canvas: string) {
    if (!ownsCanvas(db, owner, canvas) || rooms.wasDropped(canvas))
      throw new SelectionChanged('Plein 画布已移除。')
    if (rooms.withDoc(canvas, (doc) => doc.readOnly)) throw new SelectionChanged('当前画布只读。')
  }

  app.post(`${base}/import-batch`, async (c) => {
    const parsed = await parseJsonBody(c.req, ExternalMediaImportBatch)
    if (!parsed.success) return c.json({ error: 'invalid', message: '素材选择无效' }, 400)
    const ref = canonicalTarget(parsed.data)
    const { items, expectTarget } = parsed.data
    if (new Set(items.map(mediaKey)).size !== items.length)
      return c.json({ error: 'invalid', message: '素材选择包含重复版本' }, 400)
    const canvas = c.req.param('canvas')
    const owner = c.var.principal.id
    const provider = providers[ref.provider]
    if (!provider) return c.json({ error: 'unsupported', message: '此渠道未提供素材传输。' }, 422)
    return queue.run(ref, () =>
      assets.activity.run(async () => {
        const target = (await provider.resolveTarget?.(ref.target)) ?? ref.target
        if (expectTarget !== undefined && target !== expectTarget) throw stale()
        assertWritable(owner, canvas)
        const readErrors = new Map<string, unknown>()
        const read = async (selected: MediaIdentity[]) => {
          const ids = [...new Set(selected.map((item) => item.nodeId))]
          const media = await (provider.readImportMedia?.(target, ids, (id, reason) =>
            readErrors.set(id, reason),
          ) ?? provider.listMedia(target))
          return new Map(media.map((item) => [mediaKey(item), item]))
        }
        const before = await read(items)
        const links = sourceLinks(canvas, ref, target)
        const dir = await assets.tempDir('external-media-')
        const failures: ExternalMediaBatchReceipt['failures'] = []
        const fail = (item: MediaIdentity, reason: unknown) => {
          const message =
            reason instanceof z.ZodError || reason instanceof SyntaxError
              ? 'CLI 回执格式不兼容，请检查版本。'
              : reason instanceof Error
                ? reason.message
                : '素材导入失败。'
          failures.push({ nodeId: item.nodeId, assetId: item.assetId, message })
        }
        async function collect<T extends MediaIdentity, R>(
          inputs: T[],
          work: (item: T, index: number) => Promise<R>,
        ) {
          const ready: R[] = []
          for (let start = 0; start < inputs.length; start += 4) {
            const batch = inputs.slice(start, start + 4)
            const settled = await Promise.allSettled(
              batch.map((item, index) => work(item, start + index)),
            )
            settled.forEach((result, index) => {
              if (result.status === 'fulfilled') ready.push(result.value)
              else fail(batch[index]!, result.reason)
            })
          }
          return ready
        }
        try {
          const staged = await collect(items, async (item, index) => {
            const media = before.get(mediaKey(item))
            if (!media) throw readErrors.get(item.nodeId) ?? stale()
            const previous = rooms.withDoc(
              canvas,
              (doc) =>
                mediaLocation(doc, canvas, ref, target, media, links.get(media.nodeId)).assetId,
            )
            const cached =
              previous && (await assets.verifyOriginal(owner, previous).catch(() => null))
            if (cached && cached.kind === media.kind) return { ...media, cached }
            const file = join(dir, `${index}.${mediaExtension[media.kind]}`)
            const receipt = await provider.download(target, media, file)
            const mime = await validateFile(file, media.kind, maxSize, receipt)
            return { ...media, file, mime }
          })
          const after = staged.length ? await read(staged) : before
          assertWritable(owner, canvas)
          const ready = await collect(staged, async (item) => {
            const media = after.get(mediaKey(item))
            if (!media || media.kind !== item.kind) throw readErrors.get(item.nodeId) ?? stale()
            const asset =
              'file' in item
                ? await ingestMedia(assets, owner, item.file, item.mime, media)
                : item.cached
            return { media, asset }
          })
          assertWritable(owner, canvas)
          let imported = 0
          let reused = 0
          rooms.withDoc(canvas, (doc) => {
            doc.ydoc.transact(() => {
              for (const { media, asset } of ready) {
                try {
                  const result = placeMedia(
                    doc,
                    canvas,
                    ref,
                    target,
                    media,
                    asset,
                    links.get(media.nodeId),
                  )
                  if (result.created) imported++
                  else reused++
                } catch (error) {
                  fail(media, error)
                }
              }
            }, doc.origin)
          })
          if (ready.length && !rooms.get(canvas).persistNow())
            throw new Error('画布保存失败，请重试。')
          return c.json({ imported, reused, failures } satisfies ExternalMediaBatchReceipt)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      }),
    )
  })

  for (const op of ['import', 'replace'] as const)
    app.post(`${base}/${op}`, async (c) => {
      const parsed = await parseJsonBody(
        c.req,
        op === 'import' ? ExternalMediaImport : ExternalMediaReplace,
      )
      if (!parsed.success) return c.json({ error: 'invalid', message: '素材选择无效' }, 400)
      const input = { ...parsed.data, ...canonicalTarget(parsed.data) }
      const canvas = c.req.param('canvas'),
        owner = c.var.principal.id
      const provider = providers[input.provider]
      if (!provider) return c.json({ error: 'unsupported', message: '此渠道未提供素材传输。' }, 422)
      return queue.run(input, () =>
        assets.activity.run(async () => {
          const target = (await provider.resolveTarget?.(input.target)) ?? input.target
          const owned = () => assertWritable(owner, canvas)
          const selected = async () => {
            const choices = provider.readMedia
              ? await provider.readMedia(target, input.nodeId)
              : await provider.listMedia(target)
            const row = choices.find(
              (m) => m.nodeId === input.nodeId && m.assetId === input.assetId,
            )
            if (!row) throw stale()
            return row
          }
          const media = await selected()
          owned()
          const dir = await assets.tempDir('external-media-')
          try {
            if (op === 'replace') {
              if (
                !media.replaceable ||
                !provider.replace ||
                !('localAssetId' in input) ||
                typeof input.localAssetId !== 'string'
              )
                throw new Error('该版本不支持替换。')
              const source = await localSource(
                assets,
                owner,
                input.localAssetId,
                dir,
                uploadLimit(provider, maxSize),
                media.kind,
              )
              owned()
              return c.json({ assetId: await provider.replace(target, media, source.path) })
            }
            const file = join(dir, 'download.' + mediaExtension[media.kind])
            const receipt = await provider.download(target, media, file)
            const mime = await validateFile(file, media.kind, maxSize, receipt)
            const after = await selected()
            if (after.kind !== media.kind) throw stale()
            owned()
            const asset = await ingestMedia(assets, owner, file, mime, after)
            owned()
            const sourceId = sourceLinks(canvas, input, target).get(after.nodeId)
            const { created, ...imported } = rooms.withDoc(canvas, (doc) =>
              placeMedia(doc, canvas, input, target, after, asset, sourceId),
            )
            if (!rooms.get(canvas).persistNow()) throw new Error('画布保存失败，请重试。')
            return c.json(imported, created ? 201 : 200)
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        }),
      )
    })
  return app
}
