import { rm } from 'node:fs/promises'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AuthEnv } from '../auth'
import type { DB } from '../storage/db'
import { ownsCanvas } from '../storage/canvases'
import type { Rooms } from '../sync/rooms'
import type { AssetStore } from '../assets/store'
import { inputs } from '../creation/workspace'
import { parseJsonBody } from '../http/validation'
import { canonicalTarget } from './targets'
import type { ProjectQueue } from './project-queue'
import { mediaExportStore } from './media-export-store'
import { localSource, uploadLimit } from './media-files'
import { linkStore } from './store'
import type { Channels } from './channels'
import {
  canvasDraft,
  draftOperation,
  draftRequest,
  novelDraft,
  type Source,
} from './creation-drafts'

export function creationRoutes(
  db: DB,
  rooms: Rooms,
  assets: AssetStore,
  maxSize: number,
  queue: ProjectQueue,
  channels: Channels,
) {
  const app = new Hono<AuthEnv>()
  app.post('/api/canvases/:canvas/external/assemble', async (c) => {
    const parsed = await parseJsonBody(c.req, draftRequest)
    if (!parsed.success) return c.json({ error: 'invalid', message: '镜头清单无效' }, 400)
    const canvas = c.req.param('canvas'),
      owner = c.var.principal.id
    if (!ownsCanvas(db, owner, canvas)) return c.json({ error: 'not_found' }, 404)
    const ref = canonicalTarget(parsed.data)
    const o = { ...parsed.data, ...ref }
    const { media, draft } = channels[ref.provider]
    if (!draft) return c.json({ error: 'unsupported', message: '此渠道不支持镜头装配。' }, 422)
    const novel = draft === 'novel'
    if (novel && !ref.target.includes('/'))
      return c.json({ error: 'invalid', message: '短剧项目必须包含空间 ID' }, 400)
    return queue.run(ref, () =>
      assets.activity.run(async () => {
        const store = linkStore(db, canvas)
        const sources = new Map<string, Source>()
        const receipt = []
        const read = (item: (typeof o.items)[number]) => {
          if (rooms.wasDropped(canvas) || !ownsCanvas(db, owner, canvas))
            throw new Error('画布已移除')
          return rooms.withDoc(canvas, (doc) => {
            const plan = inputs(doc, item.key)
            if (doc.readOnly || plan.revision !== item.revision || plan.kind !== 'video')
              throw new Error('镜头输入已变化或只读，请重新读取')
            if (!plan.duration || !Number.isInteger(plan.duration) || plan.duration < 1)
              throw new Error('分镜表需要正整数秒数')
            if (plan.issues.length) throw new Error(plan.issues.join('，'))
            return plan
          })
        }
        async function send(localAssetId: string) {
          const cached = sources.get(localAssetId)
          if (cached) return cached
          const dir = await assets.tempDir('creation-source-')
          try {
            const source = await localSource(
              assets,
              owner,
              localAssetId,
              dir,
              uploadLimit(media, maxSize),
              'image',
            )
            const exports = mediaExportStore(db, { ...ref, canvasId: canvas, localAssetId })
            const intent = exports.begin()
            const result: Source = novel
              ? { assetId: await media.upload!(ref.target, source, intent.operationId) }
              : await media.publish!(
                  ref.target,
                  { ...source, importKind: 'external_generated' },
                  intent.operationId,
                  !!intent.remoteNodeId,
                )
            if (
              (intent.remoteAssetId && intent.remoteAssetId !== result.assetId) ||
              (intent.remoteNodeId && intent.remoteNodeId !== result.nodeId)
            )
              throw new Error('即梦原件身份变化')
            if (result.nodeId)
              exports.confirm(intent.operationId, { ...result, nodeId: result.nodeId })
            else exports.recordUpload(intent.operationId, result.assetId)
            sources.set(localAssetId, result)
            return result
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        }
        for (const item of o.items) {
          try {
            const p = read(item)
            const link = store.list(ref).find((l) => l.localId === p.element_id)
            const operation = draftOperation(canvas, ref.target, p.key)
            if (link && link.operationId !== operation)
              throw new Error('已有其他同步绑定，请使用原关联')
            const refs = []
            for (const r of p.refs) refs.push(await send(r.assetId!))
            read(item)
            const result = novel
              ? await novelDraft(o, p, refs, link?.remoteId)
              : await canvasDraft(o, p, refs, operation, link?.remoteId)
            read(item)
            if (
              store
                .list(ref)
                .some((l) => l.remoteId === result.remoteId && l.localId !== p.element_id)
            )
              throw new Error('远端镜头已关联其他节点')
            store.save({
              ...ref,
              canvasId: canvas,
              localId: p.element_id,
              operationId: operation,
              remoteId: result.remoteId,
              baseline: { title: p.key, text: result.text },
            })
            receipt.push({ key: p.key, remoteId: result.remoteId, reused: result.reused })
          } catch (err) {
            receipt.push({
              key: item.key,
              error:
                err instanceof z.ZodError || err instanceof SyntaxError
                  ? '即梦 CLI 回执格式不符，请核对'
                  : err instanceof Error
                    ? err.message
                    : '装配失败',
            })
          }
        }
        return c.json({ target: ref.target, items: receipt })
      }),
    )
  })
  return app
}
