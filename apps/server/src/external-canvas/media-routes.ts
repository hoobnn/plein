import { sha256 } from '../hash'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createElement,
  setParam,
  setResults,
  updateElement,
  type NodeResult,
  type PleinDoc,
} from '@plein/doc'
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
} from '@plein/protocol'
import { Hono } from 'hono'
import { parseJsonBody } from '../http/validation'
import { z } from 'zod'
import type { AuthEnv } from '../auth'
import { probeImage, probeMedia } from '../assets/media'
import type { AssetStore } from '../assets/store'
import { ownsCanvas } from '../storage/canvases'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { mediaExportStore, uploadReceipt, uploadReceipts } from './media-export-store'
import { canonicalTarget } from './targets'
import { ProjectQueue } from './project-queue'
import { jimengCanvasMedia } from './jimeng-canvas-media'
import { jimengNovelMedia } from './jimeng-novel-media'
import type { ExternalMediaProvider } from './media-provider'
import { linkStore } from './store'
import { externalAudioPorts } from './elements'

class SelectionChanged extends Error {}
const stale = () => new SelectionChanged('所选素材已变更，请重新载入版本列表。')

/** Detect the container from bytes before giving it to a decoder. Remote URLs,
 * playlists, SVGs and arbitrary files do not represent an importable media stream. */
function containerMime(b: Buffer, kind: RemoteMedia['kind']) {
  const ascii = (offset: number, text: string) =>
    b.toString('latin1', offset, offset + text.length) === text
  if (kind === 'image') {
    if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
    if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp'
    if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif'
    if (ascii(4, 'ftypavif') || ascii(4, 'ftypavis')) return 'image/avif'
  } else {
    if (ascii(4, 'ftyp'))
      return kind === 'audio' ? 'audio/mp4' : ascii(8, 'qt  ') ? 'video/quicktime' : 'video/mp4'
    if (b.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) && b.includes(Buffer.from('webm')))
      return kind + '/webm'
    if (ascii(0, 'OggS')) return kind + '/ogg'
    if (kind === 'audio') {
      if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav'
      if (ascii(0, 'fLaC')) return 'audio/flac'
      if (b[0] === 0xff && ((b[1] ?? 0) & 0xf6) === 0xf0) return 'audio/aac'
      if (ascii(0, 'ID3') || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg'
    }
  }
  throw new Error('文件内容与选定的媒体类型不符，或暂不支持此容器格式。')
}

async function validateFile(
  path: string,
  kind: RemoteMedia['kind'],
  maxSize: number,
  receipt?: { size: number; sha256: string } | void,
) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.size === 0 ||
      stat.size > maxSize ||
      (receipt && receipt.size !== stat.size)
    )
      throw new Error('素材文件大小异常或超出上传上限。')
    const header = Buffer.alloc(512)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    const mime = containerMime(header.subarray(0, bytesRead), kind)
    if (receipt) {
      const hash = createHash('sha256')
      for await (const chunk of file.createReadStream({ autoClose: false, start: 0 }))
        hash.update(chunk)
      if (hash.digest('hex') !== receipt.sha256) throw new Error('素材校验和与下载回执不一致。')
    }
    const probe = kind === 'image' ? await probeImage(path) : await probeMedia(path)
    if (
      (kind === 'image' && (!probe.width || !probe.height)) ||
      (kind === 'video' && !probe.hasVideo) ||
      (kind === 'audio' && (!probe.hasAudio || probe.hasVideo))
    )
      throw new Error('未找到所选类型的有效媒体内容。')
    return mime
  } finally {
    await file.close()
  }
}

export async function localSource(
  assets: AssetStore,
  owner: string,
  id: string,
  dir: string,
  maxSize: number,
  expected?: RemoteMedia['kind'],
) {
  const local = await assets.verifyOriginal(owner, id)
  if (local.kind === 'file' || (expected && local.kind !== expected))
    throw new Error('请选择相同类型的图片、音频或视频。')
  const path = assets.originalPath(local.id)
  const mime = await validateFile(path, local.kind, maxSize)
  const extension =
    mime === 'audio/mp4'
      ? 'm4a'
      : mime.split('/')[1]!.replace('mpeg', 'mp3').replace('quicktime', 'mov')
  const source = join(dir, 'source.' + extension)
  await copyFile(path, source, constants.COPYFILE_EXCL)
  return { path: source, kind: local.kind, title: local.name }
}
type StoredAsset = Awaited<ReturnType<AssetStore['ingest']>>
type MediaIdentity = Pick<RemoteMedia, 'nodeId' | 'assetId'>
const mediaKey = (media: MediaIdentity) => JSON.stringify([media.nodeId, media.assetId])

function mediaElementId(canvas: string, ref: Target, media: MediaIdentity) {
  return (
    'el_external_' +
    sha256(JSON.stringify([canvas, ref.provider, ref.target, media.nodeId, media.assetId]))
  )
}

function mediaLocation(
  doc: PleinDoc,
  canvas: string,
  ref: Target,
  target: string,
  media: RemoteMedia,
  sourceId?: string,
) {
  const id = mediaElementId(canvas, { ...ref, target }, media)
  const existing = doc.get(id) ?? doc.get(mediaElementId(canvas, ref, media))
  const source = sourceId ? doc.get(sourceId) : undefined
  const port = !existing && source && source.kind === 'node' ? source.ports?.outputs[0] : undefined
  const carrier = port?.type === media.kind ? source : undefined
  const audioCard =
    !existing &&
    media.kind === 'audio' &&
    media.audioNode &&
    source &&
    (source.kind === 'audio' ||
      (source.kind === 'markdown' &&
        !Array.from(doc.edges()).some(
          (edge) => edge.from[0] === source.id || edge.to[0] === source.id,
        )))
      ? source
      : undefined
  const result = (carrier ?? audioCard)?.results?.find((result) => result.id === id)
  const assetId =
    existing?.kind === media.kind
      ? existing.assetId
      : result?.value.type === media.kind
        ? result.value.assetId
        : undefined
  return { id, existing, carrier, audioCard, source, port, assetId }
}

async function ingestMedia(
  assets: AssetStore,
  owner: string,
  file: string,
  mime: string,
  media: RemoteMedia,
) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const asset = await assets.ingest(owner, fd.createReadStream({ autoClose: false }), {
      mime,
      name: media.title || '画布素材',
    })
    if (asset.kind !== media.kind) throw new Error('已有素材与所选媒体类型不一致。')
    return asset
  } finally {
    await fd.close()
  }
}

function placeMedia(
  doc: PleinDoc,
  canvas: string,
  ref: Target,
  target: string,
  media: RemoteMedia,
  asset: StoredAsset,
  sourceId?: string,
) {
  const { id, existing, carrier, audioCard, source, port, assetId } = mediaLocation(
    doc,
    canvas,
    ref,
    target,
    media,
    sourceId,
  )
  if (existing || assetId) {
    if (assetId !== asset.id) throw new SelectionChanged('已导入的元素使用了不同素材，请核对原件。')
    return { elementId: (existing ?? carrier ?? audioCard)!.id, assetId: asset.id, created: false }
  }
  const targetCard = carrier ?? (audioCard && !audioCard.assetId ? audioCard : undefined)
  if (targetCard) {
    if (targetCard.locked) throw new SelectionChanged('Plein 来源节点已锁定。')
    const result: NodeResult = {
      id,
      port: port?.id ?? 'audio',
      runId: id,
      at: Date.now(),
      value: { type: media.kind, assetId: asset.id, mime: asset.mime },
    }
    doc.ydoc.transact(() => {
      if (targetCard === audioCard) {
        if (targetCard.kind === 'markdown') doc.mutable(targetCard.id)!.set('kind', 'audio')
        updateElement(doc, targetCard.id, { assetId: asset.id, ports: externalAudioPorts })
        setParam(doc, targetCard.id, 'preserveMediaSize', true)
      }
      setResults(doc, targetCard.id, [...(targetCard.results ?? []), result])
    }, doc.origin)
    return { elementId: targetCard.id, assetId: asset.id, created: true }
  }
  const parentId = source?.parentId ?? null
  const x = doc.children(parentId).reduce((max, el) => Math.max(max, el.x + el.w + 32), 0)
  createElement(doc, {
    id,
    kind: media.kind,
    x,
    y: source?.y ?? 0,
    w: 320,
    h:
      asset.width && asset.height
        ? Math.max(1, Math.round((320 * asset.height) / asset.width))
        : media.kind === 'audio'
          ? 80
          : 180,
    assetId: asset.id,
    name: media.title,
    parentId,
  })
  return { elementId: id, assetId: asset.id, created: true }
}

const mediaExtension = { image: 'png', audio: 'mp3', video: 'mp4' } as const

export function externalMediaRoutes(
  db: DB,
  rooms: Rooms,
  assets: AssetStore,
  maxSize: number,
  providers: Partial<Record<ExternalPlatform, ExternalMediaProvider>> = {
    'jimeng-canvas': jimengCanvasMedia,
    'jimeng-novel': jimengNovelMedia,
  },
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
    const stale = err instanceof SelectionChanged
    const message =
      err instanceof z.ZodError || err instanceof SyntaxError
        ? 'CLI 回执格式不兼容，请检查版本。'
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
      if (action === 'upload' && ref.provider === 'jimeng-novel' && !ref.target.includes('/'))
        return c.json({ error: 'invalid', message: '请先确认短剧空间及项目。' }, 400)
      if (!provider || !(action === 'upload' ? upload : publish))
        return c.json({ error: 'unsupported', message: '此平台未提供素材发布接口。' }, 422)
      const canvas = c.req.param('canvas'),
        owner = c.var.principal.id
      return queue.run(ref, async () => {
        const target = (await provider.resolveTarget?.(ref.target)) ?? ref.target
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
              ref.provider === 'jimeng-novel' ? Math.min(maxSize, 128 * 1024 * 1024) : maxSize,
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
            const intent = store.begin()
            if (action === 'upload' && upload) {
              const assetId = await upload(target, source, intent.operationId)
              if (intent.remoteAssetId && intent.remoteAssetId !== assetId)
                throw new SelectionChanged('上传资源身份已变化，请核对即梦素材。')
              store.recordUpload(intent.operationId, assetId)
              return c.json(
                uploadReceipt({ provider: ref.provider, target }, assetId, intent.remoteNodeId),
              )
            }
            if (!publish) throw new Error('此平台未提供素材发布接口。')
            const result = await publish(target, source, intent.operationId, !!intent.remoteNodeId)
            if (
              intent.remoteNodeId &&
              (intent.remoteNodeId !== result.nodeId || intent.remoteAssetId !== result.assetId)
            )
              throw new SelectionChanged('已验证的发布身份发生变化，请核对即梦项目。')
            store.confirm(intent.operationId, result)
            return c.json(result)
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        })
      })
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
    if (!provider) return c.json({ error: 'unsupported', message: '此平台未提供素材传输。' }, 422)
    return queue.run(ref, () =>
      assets.activity.run(async () => {
        const target = (await provider.resolveTarget?.(ref.target)) ?? ref.target
        if (expectTarget !== undefined && target !== expectTarget) throw stale()
        assertWritable(owner, canvas)
        const ids = [...new Set(items.map((item) => item.nodeId))]
        const read = async () =>
          new Map(
            (await (provider.readImportMedia?.(target, ids) ?? provider.listMedia(target))).map(
              (item) => [mediaKey(item), item],
            ),
          )
        const before = await read()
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
            if (!media) throw stale()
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
          const after = staged.length ? await read() : before
          assertWritable(owner, canvas)
          const ready = await collect(staged, async (item) => {
            const media = after.get(mediaKey(item))
            if (!media || media.kind !== item.kind) throw stale()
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
      if (!provider) return c.json({ error: 'unsupported', message: '此平台未提供素材传输。' }, 422)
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
                maxSize,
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
