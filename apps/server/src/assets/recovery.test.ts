import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { API, type Asset } from '@plein/protocol'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { Server } from '../app'
import { assets } from '../storage/schema'
import { bootServer, request, until } from '../testing'
import * as media from './media'

afterEach(() => vi.restoreAllMocks())

async function png() {
  return new Uint8Array(
    await sharp({ create: { width: 31, height: 18, channels: 3, background: '#1eaf56' } })
      .png()
      .toBuffer(),
  )
}

async function upload(server: Server, body: Uint8Array, mime = 'image/png', name = 'green.png') {
  const result = await request(server, API.assets, {
    method: 'POST',
    headers: { 'content-type': mime, 'x-file-name': name },
    body,
  })
  expect(result.status).toBe(201)
  return (await result.json()) as Asset
}

it.each(['缺失', '截断', '同长度损坏'])(
  '重复上传时补回%s的原件，保留标识和名称，支持备份与安排恢复',
  async (fault) => {
    const { server } = await bootServer()
    const data = await png()
    const first = await upload(server, data)
    const file = server.assets.originalPath(first.id)
    const backup = await server.maintenance!.backup()
    if (fault === '缺失') await rm(file)
    else await writeFile(file, fault === '截断' ? data.subarray(0, 6) : new Uint8Array(data.length))
    expect(await upload(server, data, 'image/png', 'other.png')).toEqual(first)
    const response = await request(server, API.asset(first.id))
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(data)
    await server.maintenance!.backup()
    await expect(server.maintenance!.scheduleRestore(backup.id)).resolves.toMatchObject({
      requestedAt: expect.any(Number),
    })
  },
)

it('无法补回时报告失败，清理暂存副本', async () => {
  const { server, dataDir } = await bootServer()
  const data = await png()
  const first = await upload(server, data)
  const path = server.assets.originalPath(first.id)
  await rm(path)
  await mkdir(path)
  const before = await readdir(join(dataDir, 'tmp'))
  await expect(server.assets.ingest('local', new Response(data).body!, first)).rejects.toThrow()
  expect(await readdir(join(dataDir, 'tmp'))).toEqual(before)
})

it('无 MIME 时按内容识别 PNG，正确重传补回文件名但不重复建条目', async () => {
  const { server } = await bootServer()
  await until(() => server.mediaIndex.ready)
  const bytes = await png()
  const first = await upload(server, bytes, 'application/octet-stream', 'untitled')
  expect(first).toMatchObject({ kind: 'image', mime: 'image/png', width: 31, height: 18 })
  expect(await upload(server, bytes)).toMatchObject({ id: first.id, name: 'green.png' })
  expect(server.mediaIndex.list('local', { q: '', limit: 10 }).items).toMatchObject([
    { id: first.id },
  ])
  const plain = new TextEncoder().encode('plain text')
  await upload(server, plain, 'application/octet-stream', 'untitled')
  expect(await upload(server, plain)).toMatchObject({ kind: 'file', variants: [] })
})

it.each([API.assets, API.presetImages])(
  '旧的普通文件记录通过 %s 重新上传后只升级一次，缩略图可读',
  async (endpoint) => {
    const { server } = await bootServer()
    await until(() => server.mediaIndex.ready)
    const bytes = await png()
    const first = await upload(server, bytes)
    const { id } = first
    server.db
      .update(assets)
      .set({
        kind: 'file',
        mime: 'application/octet-stream',
        width: null,
        height: null,
        variants: '[]',
      })
      .where(eq(assets.id, id))
      .run()
    for (const variant of first.variants) await rm(server.assets.variantPath(id, variant))
    expect(server.mediaIndex.list('local', { q: '', limit: 10 }).items).toEqual([])
    const res = await request(server, endpoint, {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: bytes,
    })
    expect(res.status).toBe(201)
    expect(server.assets.get('local', id)).toEqual(first)
    expect(server.assets.scope('local', id)).toBe(endpoint === API.assets ? 'media' : 'both')
    expect(server.mediaIndex.list('local', { q: '', limit: 10 }).items).toMatchObject([{ id }])
    const response = await request(server, API.asset(id) + '/thumb-256')
    expect(response.status).toBe(200)
    expect(await sharp(await response.arrayBuffer()).metadata()).toMatchObject({
      format: 'webp',
      width: 31,
      height: 18,
    })
  },
)

it('普通和预设入口并发补回缩略图只生成一次，失败时移除失效元数据，原件恢复后可重试', async () => {
  const { server } = await bootServer()
  const bytes = await png()
  const first = await upload(server, bytes)
  const { id } = first
  await request(server, API.presetImages, { method: 'POST', body: bytes })
  const path = server.assets.variantPath(id, 'thumb-256')
  await rm(path)
  const thumb = vi.spyOn(media, 'imageThumb')
  const get = () => request(server, API.asset(id) + '/thumb-256')
  const replies = await Promise.all([get(), get(), request(server, API.presetImage(id, true))])
  for (const response of replies) {
    expect(response.status).toBe(200)
    await response.arrayBuffer()
  }
  expect(thumb).toHaveBeenCalledTimes(1)
  expect(await server.assets.readOriginal('local', id)).toEqual(bytes)
  await writeFile(path, '')
  await writeFile(server.assets.originalPath(id), new Uint8Array(bytes.length))
  expect((await get()).status).toBe(404)
  expect(thumb).toHaveBeenCalledTimes(1)
  expect(server.assets.get('local', id)?.variants).toEqual(['thumb-1024'])
  await upload(server, bytes)
  const retry = await get()
  expect(retry.status).toBe(200)
  await retry.arrayBuffer()
  expect(thumb).toHaveBeenCalledTimes(2)
  expect(server.assets.get('local', id)?.variants).toContain('thumb-256')
})

it('补回从未生成的视频封面，优先用视频流时长', async () => {
  const { server } = await bootServer()
  const ffmpeg = vi.spyOn(media, 'hasFfmpeg').mockResolvedValue(false)
  const asset = await upload(server, new Uint8Array([4, 5, 6]), 'video/mp4', 'movie.mp4')
  expect(asset.variants).toEqual([])
  ffmpeg.mockResolvedValue(true)
  vi.spyOn(media, 'probeMedia').mockResolvedValue({
    hasVideo: true,
    hasAudio: true,
    duration: 9,
    videoDuration: 1,
  })
  const poster = vi
    .spyOn(media, 'videoPoster')
    .mockImplementation(async (_, out) => writeFile(out, 'poster'))
  expect(await server.assets.ensureVariant(asset, 'poster')).toBe(true)
  expect(poster).toHaveBeenCalledWith(server.assets.originalPath(asset.id), expect.any(String), 1)
  expect(server.assets.get('local', asset.id)?.variants).toEqual(['poster'])
})
