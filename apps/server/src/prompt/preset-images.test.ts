import { API, type PresetChangeResult } from '@plein/protocol'
import { builtinPreset } from '@plein/nodes'
import { Hono } from 'hono'
import sharp from 'sharp'
import { expect, it } from 'vite-plus/test'
import type { AuthEnv } from '../auth'
import { addNode, bootServer, createCanvas, request, until } from '../testing'
import { presetImageRoutes } from './preset-image-routes'
import { presetRoutes } from './preset-routes'

const file = async (background: string) =>
  new Uint8Array(
    await sharp({
      create: { width: 80, height: 48, channels: 3, background },
    })
      .png()
      .toBuffer(),
  )
const post = (body: RequestInit['body']) => ({
  method: 'POST',
  headers: { 'content-type': 'image/png' },
  body,
})
const json = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })

it('普通导入同一预设图后，已有分镜来源立即可见，结果与重建一致', async () => {
  const { server } = await bootServer()
  await until(() => server.mediaIndex.ready)
  const { id: canvasId, doc } = await createCanvas(server)
  const png = await file('#449933')
  const { id } = (await (await request(server, API.presetImages, post(png))).json()) as {
    id: string
  }
  const board = addNode(doc, 'plein/storyboard', { params: { styleImages: [id] } })
  server.rooms.get(canvasId).flush()
  const list = () => server.mediaIndex.list('local', { q: '', limit: 10 }).items
  expect(list()).toEqual([])
  expect((await request(server, API.asset(id) + '/sources')).status).toBe(404)
  expect((await request(server, API.assets, post(png))).status).toBe(201)
  const promoted = list()
  expect(promoted).toMatchObject([{ id, sourceCount: 1, sources: [{ canvasId, nodeId: board }] }])
  const projectId = promoted[0]!.sources[0]!.projectId!
  expect(server.mediaIndex.list('local', { q: '', limit: 10, projectId }).items).toEqual(promoted)
  await server.mediaIndex.rebuild()
  expect(list()).toEqual(promoted)
})

it('内置项单独上传、复制、恢复，图片不进素材库也不会被恢复默认连带清除', async () => {
  const { server } = await bootServer()
  const png = await file('#8493f2')
  const upload = await request(server, API.presetImages, post(png))
  expect(upload.status).toBe(201)
  const { id } = (await upload.json()) as { id: string }
  const { id: key, ...base } = builtinPreset('plein/style-film')!
  const content = { ...base, images: [id] }
  const save = async (body: unknown) => {
    const response = await request(server, API.presets, json(body))
    expect(response.status).toBe(200)
    return (await response.json()) as PresetChangeResult
  }
  const first = await save({ action: 'update', id: key, revision: null, content })
  expect(first.prompts.find((p) => p.id === key)?.images).toEqual([id])
  const copy = await save({ action: 'create', content: { ...content, title: '胶片副本' } })
  const reset = await save({ action: 'remove', id: key, revision: first.presetEdits[0]!.revision })
  expect(reset.prompts.find((p) => p.id === key)?.images).toBeUndefined()
  expect(reset.prompts.find((p) => p.id === copy.id)?.images).toEqual([id])
  expect(new Uint8Array(await (await request(server, API.presetImage(id))).arrayBuffer())).toEqual(
    png,
  )
  // 即使尚未在作品里套用过，个人预设所持有的原图也必须受到清理保护。
  expect((await server.maintenance!.space()).referencedAssets).toBe(1)
  const thumb = await request(server, API.presetImage(id, true))
  expect(thumb.headers.get('content-type')).toBe('image/webp')
  await thumb.arrayBuffer()
  await server.mediaIndex.rebuild()
  for (const query of ['', '?removed=1', '?kind=image']) {
    expect(await (await request(server, API.assets + query)).json()).toMatchObject({ items: [] })
  }
  expect((await request(server, API.asset(id) + '/sources')).status).toBe(404)
  const media = await request(server, API.assets, {
    ...post(png),
    headers: { 'content-type': 'image/png', 'x-file-name': 'other.png' },
  })
  expect(media.status).toBe(201)
  expect(await (await request(server, API.assets)).json()).toMatchObject({
    items: [{ id, name: 'other.png' }],
  })
  await request(server, API.assets + '/removal', json({ ids: [id], removed: true }))
  await request(server, API.presetImages, post(png))
  expect(await (await request(server, API.assets)).json()).toMatchObject({ items: [] })
  expect(await (await request(server, API.assets + '?removed=1')).json()).toMatchObject({
    items: [{ id }],
  })
  expect((await request(server, API.presetImage(id), { method: 'HEAD' })).status).toBe(200)
})

it('拒绝伪装文件、普通素材编号、跨账号图片、只读上传和重复或越界引用', async () => {
  const { server } = await bootServer()
  await until(() => server.mediaIndex.ready)
  const app = new Hono<AuthEnv>()
    .use('*', (c, next) => {
      c.set('principal', { id: 'other', role: c.req.header('x-viewer') ? 'viewer' : 'owner' })
      return next()
    })
    .route('/', presetImageRoutes(server.db, server.assets))
    .route('/', presetRoutes(server.db, server.plugins))
  const png = await file('#f77664')
  expect(
    (await app.request(API.presetImages, { ...post(png), headers: { 'x-viewer': '1' } })).status,
  ).toBe(403)
  expect((await request(server, API.presetImages, post('bad'))).status).toBe(400)
  const { id } = (await (await request(server, API.assets, post(png))).json()) as { id: string }
  const create = (images: string[]) =>
    json({
      action: 'create',
      content: { kind: 'style', title: '画风', template: '大块色面', images },
    })
  expect((await request(server, API.presetImage(id))).status).toBe(404)
  expect((await request(server, API.presets, create([id]))).status).toBe(400)
  expect((await request(server, API.presetImages, post(png))).status).toBe(201)
  expect((await app.request(API.presetImage(id))).status).toBe(404)
  expect((await app.request(API.presets, create([id]))).status).toBe(400)
  for (const ids of [[id, id], ['not-id'], ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(64))]) {
    expect((await request(server, API.presets, create(ids))).status).toBe(400)
  }
  expect((await request(server, API.presets, create([id]))).status).toBe(200)
})
