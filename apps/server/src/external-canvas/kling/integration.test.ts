import { createHash } from 'node:crypto'
import type { Page, Response as PageResponse } from 'playwright-core'
import { setText } from '@plein/doc'
import { API, externalMediaPath, type ExternalPreview, type ExternalRow } from '@plein/protocol'
import sharp from 'sharp'
import { expect, it, vi } from 'vite-plus/test'
import { bootServer, createCanvas, request } from '../../testing'
import { KlingBrowser } from './browser'
import { graphPath, klingCanvasUrl, klingOrigin } from './graph'

it('可灵网页快照经真实 HTTP 路由导入便签和图片，复用素材，拒绝过期写回', async () => {
  const target = '90071992547409937'
  const bytes = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'navy' } })
    .png()
    .toBuffer()
  const url = 'https://p4-kling.klingai.com/a.png?signature=private'
  const layout = { x: 100, y: 120, width: 200, height: 180 }
  const note = { ...layout, id: 'note', nodeType: 'NOTE', text: '# 序章\n\n**风起**' }
  const data = {
    graphId: target,
    version: 2,
    coverScale: 1,
    nodes: [
      note,
      { ...layout, x: 360, id: 'image-card', nodeType: 'GROUP', label: '第一镜' },
      { ...layout, id: 'slot', nodeType: 'GROUP', parentId: 'image-card', show: false },
      {
        ...layout,
        id: 'slot:asset',
        nodeType: 'ASSET',
        show: false,
        parentId: 'slot',
        infoData: {
          materialId: '55',
          contentType: 'image',
          resource: { resource: url },
        },
      },
    ],
  }
  const page = {
    goto: async () => {},
    url: () => klingCanvasUrl + '?project=' + target,
    waitForResponse: async (predicate: (r: PageResponse) => Promise<boolean> | boolean) => {
      const response = {
        url: () => klingOrigin + graphPath + 'snapshot',
        status: () => 200,
        json: async () => ({ status: 200, result: 1, data }),
      } as unknown as PageResponse
      if (await predicate(response)) return response
      return new Promise(() => {})
    },
  } as unknown as Page
  const { server } = await bootServer()
  const { id, doc } = await createCanvas(server)
  const browser = vi.spyOn(KlingBrowser.prototype, 'withPage').mockImplementation((fn) => fn(page))
  const download = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    expect(String(input)).toBe(url)
    return new Response(new Uint8Array(bytes))
  })
  try {
    const ref = { provider: 'kling-canvas', target }
    const post = (path: string, body: object = {}) =>
      request(server, path, { method: 'POST', body: JSON.stringify({ ...ref, ...body }) })
    const preview = async () => {
      const res = await post(API.externalCanvas(id, 'preview'))
      expect(res.status).toBe(200)
      return ((await res.json()) as ExternalPreview).rows
    }
    const select = ({ revision, rowId }: ExternalRow) => ({ rowId, revision })
    const initial = await preview()
    expect(initial).toHaveLength(2)
    expect(JSON.stringify(initial)).not.toContain('private')
    expect(
      (await post(API.externalCanvas(id, 'pull-new'), { rows: initial.map(select) })).status,
    ).toBe(200)
    const linked = await preview()
    const noteRow = linked.find((row) => row.remoteId === 'note')!
    const image = linked.find((row) => row.remoteId === 'image-card')!
    expect(doc.get(noteRow.localId!)).toMatchObject({
      kind: 'markdown',
      name: '序章',
      text: '**风起**',
      x: 100,
      y: 120,
    })
    const payload = { items: [{ nodeId: 'image-card', assetId: '55' }] }
    const batch = async () => (await post(externalMediaPath(id, 'import-batch'), payload)).json()
    expect(await batch()).toMatchObject({ imported: 1, reused: 0 })
    expect(await batch()).toMatchObject({ imported: 0, reused: 1 })
    expect(download).toHaveBeenCalledTimes(1)
    expect(doc.get(image.localId!)?.results).toMatchObject([
      { value: { assetId: createHash('sha256').update(bytes).digest('hex') } },
    ])
    setText(doc, noteRow.localId!, '新正文')
    const edited = (await preview()).find((row) => row.remoteId === 'note')!
    expect(edited.actions).toContain('push')
    note.text = '另一台电脑已修改'
    expect(
      (await post(API.externalCanvas(id, 'apply'), { ...select(edited), action: 'push' })).status,
    ).toBe(409)
    expect(doc.get(noteRow.localId!)?.text).toBe('新正文')
  } finally {
    browser.mockRestore()
    download.mockRestore()
  }
})

it('登录失效或网页登录到其他项目时立即中止，不把其他画布当成所选项目', async () => {
  const { openGraph } = await import('./browser')
  const site = (path: string, data: unknown, status = 200) =>
    ({
      goto: async () => {},
      url: () => klingCanvasUrl + '?project=456',
      waitForResponse: async (predicate: (r: PageResponse) => Promise<boolean> | boolean) => {
        const response = {
          url: () => klingOrigin + path,
          status: () => status,
          json: async () => ({ status: 200, result: 1, data }),
        } as unknown as PageResponse
        if (!(await predicate(response))) throw new Error('unexpected wait')
        return response
      },
    }) as unknown as Page
  for (const status of [200, 401, 403])
    await expect(
      openGraph(site('/api/user/login_status', { login: false }, status), '123'),
    ).rejects.toThrow('需要登录')
  const graph = { graphId: '123', version: 0, nodes: [] }
  await expect(openGraph(site(graphPath + 'snapshot', graph), '123')).rejects.toThrow('不同的项目')
  await expect(openGraph(site(graphPath + 'snapshot', graph), '456')).rejects.toThrow('不同的项目')
})
