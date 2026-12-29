import { rm, writeFile } from 'node:fs/promises'
import { createElement } from '@plein/doc'
import { API, type Asset, type Canvas, type ProjectImportPreview } from '@plein/protocol'
import sharp from 'sharp'
import { expect, it } from 'vite-plus/test'
import { bootServer, createCanvas, request, until } from '../testing'

it.each(['缺失', '同长度损坏'])(
  '导入完整项目包补回本机%s的原件，保留移除状态且能备份恢复',
  async (fault) => {
    const { server } = await bootServer()
    await until(() => server.mediaIndex.ready)
    const bytes = new Uint8Array(
      await sharp({
        create: { width: 16, height: 16, channels: 3, background: '#ff8231' },
      })
        .png()
        .toBuffer(),
    )
    const { id: canvasId, doc } = await createCanvas(server)
    const { projectId } = (await (
      await request(server, '/api/canvases/' + canvasId)
    ).json()) as Canvas
    const original = (await (
      await request(server, API.assets, {
        method: 'POST',
        headers: { 'content-type': 'image/png', 'x-file-name': 'original.png' },
        body: bytes,
      })
    ).json()) as Asset
    const { id } = original
    createElement(doc, { kind: 'image', assetId: id, x: 0, y: 0, w: 16, h: 16 })
    const bundle = await request(server, `/api/projects/${projectId}/package`)
    expect(bundle.status).toBe(200)
    const body = await bundle.arrayBuffer()
    server.mediaIndex.setRemoved('local', [id], true)
    const file = server.assets.originalPath(id)
    if (fault === '缺失') await rm(file)
    else await writeFile(file, new Uint8Array(bytes.length))

    const preview = await request(server, '/api/project-imports', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
    })
    expect(preview.status).toBe(201)
    const { token } = (await preview.json()) as ProjectImportPreview
    const committed = await request(server, '/api/project-imports/' + token, { method: 'POST' })
    expect(committed.status).toBe(201)
    expect(await server.assets.verifyOriginal('local', id)).toEqual(original)
    expect(new Uint8Array(await (await request(server, API.asset(id))).arrayBuffer())).toEqual(
      bytes,
    )
    expect(server.mediaIndex.list('local', { q: '', limit: 10 }).items).toHaveLength(0)
    expect(server.mediaIndex.list('local', { q: '', limit: 10, removed: '1' }).items).toMatchObject(
      [{ id }],
    )
    const backup = await server.maintenance!.backup()
    await expect(server.maintenance!.scheduleRestore(backup.id)).resolves.toMatchObject({
      requestedAt: expect.any(Number),
    })
  },
)
