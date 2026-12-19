import { createReadStream } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { openDb } from '../storage/db'
import { tempDir } from '../testing'
import * as media from './media'
import { AssetStore } from './store'

afterEach(() => vi.restoreAllMocks())

describe('资产入库资源清理', () => {
  it('源文件在打开时丢失，立即导入与维护期间排队导入均返回原错误，不残留暂存文件', async () => {
    const dir = tempDir('plein-store-')
    const db = openDb(dir)
    const store = new AssetStore(dir, db, 1024)
    const missing = () => createReadStream(join(dir, 'missing.png'))
    const ingest = (source: Readable) =>
      store.ingest('local', source, { mime: 'image/png', name: 'missing.png' })
    try {
      await store.init()
      await expect(ingest(missing())).rejects.toMatchObject({ code: 'ENOENT' })
      const source = missing()
      const locked = store.activity.exclusive(async () => {
        await new Promise<void>((resolve) => source.once('close', resolve))
      })
      const queued = ingest(source)
      await locked
      await expect(queued).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(join(dir, 'tmp'))).toEqual([])
    } finally {
      db.$client.close()
    }
  })

  it('衍生物写入失败保留原件和已完成的衍生物，删除未完成文件', async () => {
    const dir = tempDir('plein-store-')
    const db = openDb(dir)
    const store = new AssetStore(dir, db, 16 * 1024 * 1024)
    await store.init()
    const original = media.imageThumb
    vi.spyOn(media, 'imageThumb').mockImplementation(async (src, out, size) => {
      if (size === 256) return original(src, out, size)
      await writeFile(out, 'partial thumbnail')
      throw new Error('disk full')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const bytes = await sharp({
        create: { width: 16, height: 16, channels: 3, background: '#123456' },
      })
        .png()
        .toBuffer()
      const asset = await store.ingest('local', Readable.from([bytes]), {
        mime: 'image/png',
        name: 'sample.png',
      })
      expect(asset.variants).toEqual(['thumb-256'])
      expect(await store.readOriginal('local', asset.id)).toEqual(new Uint8Array(bytes))
      expect((await readdir(dirname(store.originalPath(asset.id)))).sort()).toEqual(
        [asset.id, `${asset.id}.thumb-256.webp`].sort(),
      )
    } finally {
      db.$client.close()
    }
  })
})
