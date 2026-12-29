import { rm } from 'node:fs/promises'
import { API } from '@plein/protocol'
import { Hono } from 'hono'
import sharp from 'sharp'
import { type AssetStore, presetImage, UploadTooLargeError } from '../assets/store'
import type { AuthEnv } from '../auth'
import { sendFile } from '../http/files'
import type { DB } from '../storage/db'

const missing = { error: 'not_found', message: '预设参考图不存在' }
const invalid = { error: 'invalid', message: '请选择可正常打开的 JPG、PNG 或 WebP 静态图片' }

/** 预设独立上传与读取。仅复用底层文件去重、缩略图和备份，不在素材库建立条目。 */
export function presetImageRoutes(db: DB, store: AssetStore) {
  return new Hono<AuthEnv>()
    .post(API.presetImages, async (c) => {
      const { id: owner, role } = c.var.principal
      if (role === 'viewer')
        return c.json({ error: 'forbidden', message: '只读成员不能添加预设参考图' }, 403)
      const body = c.req.raw.body
      if (!body) return c.json(invalid, 400)
      try {
        return await store.activity.run(async () => {
          const { tmpFile, id, size } = await store.stageUpload(body)
          try {
            // 不按文件名或请求头判断图片格式。先解码再发布，以免损坏的文件占住预设。
            const image = sharp(tmpFile)
            const meta = await image.metadata().catch(() => null)
            if (!meta || !['jpeg', 'png', 'webp'].includes(meta.format) || (meta.pages ?? 1) > 1)
              return c.json(invalid, 400)
            const valid = await image
              .resize(1, 1)
              .toBuffer()
              .then(
                () => true,
                () => false,
              )
            if (!valid) return c.json(invalid, 400)
            const current = store.get(owner, id)
            if (current && current.kind !== 'image') return c.json(invalid, 400)
            const asset = await store.place(tmpFile, id, size, {
              mime: 'image/' + meta.format,
              name: '预设参考图.' + meta.format,
            })
            if (!asset.variants.includes('thumb-256')) return c.json(invalid, 400)
            store.insert(db, owner, asset, 'preset')
            return c.json({ id }, 201)
          } finally {
            await rm(tmpFile, { force: true })
          }
        })
      } catch (err) {
        if (err instanceof UploadTooLargeError)
          return c.json({ error: 'too_large', message: err.message }, 413)
        throw err
      }
    })
    .on(['GET', 'HEAD'], '/api/presets/images/:id/:variant?', (c) => {
      const { id, variant } = c.req.param()
      const owner = c.var.principal.id
      if (!/^[0-9a-f]{64}$/.test(id) || (variant && variant !== 'thumb'))
        return c.json(missing, 404)
      const asset = presetImage(db, owner, id)
      if (!asset) return c.json(missing, 404)
      return variant
        ? sendFile(c, store.variantPath(id, 'thumb-256'), { mime: 'image/webp' })
        : sendFile(c, store.originalPath(id), { mime: asset.mime })
    })
}
