import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { Hono } from 'hono'
import sharp from 'sharp'
import { expect, it, vi } from 'vite-plus/test'
import { createElement, elementMedia } from '@plein/doc'
import type { RemoteMedia } from '@plein/protocol'
import { externalMediaPath } from '@plein/protocol'
import type { AuthEnv } from '../auth'
import { bootServer, createCanvas } from '../testing'
import { externalMediaRoutes } from './media-routes'
import { ProjectQueue } from './project-queue'
import type { ExternalMediaProvider } from './media-provider'
import { linkStore } from './store'
import { ffmpegBin } from '../assets/media'
import { importCard } from './elements'

async function setup(resolveTarget?: ExternalMediaProvider['resolveTarget']) {
  const { server } = await bootServer()
  const { id, doc } = await createCanvas(server)
  const bytes = await sharp({ create: { width: 32, height: 24, background: 'red', channels: 3 } })
    .png()
    .toBuffer()
  const media: RemoteMedia = {
    nodeId: '1001',
    assetId: '2001',
    title: '开场',
    kind: 'image',
    replaceable: true,
  }
  const listMedia = vi.fn(async () => [media])
  const download = vi.fn<ExternalMediaProvider['download']>(async (_target, _r, file) => {
    await writeFile(file, bytes)
    return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
  const replace = vi.fn<NonNullable<ExternalMediaProvider['replace']>>(
    async (_target, _r, file) => {
      expect(await readFile(file)).toEqual(bytes)
      expect(file).toMatch(/source\.png$/)
      return 'new-asset'
    },
  )
  const publish = vi.fn<NonNullable<ExternalMediaProvider['publish']>>(
    async (_target, source, op) => {
      expect(await readFile(source.path)).toEqual(bytes)
      return { nodeId: 'node_published', assetId: op }
    },
  )
  const upload = vi.fn<NonNullable<ExternalMediaProvider['upload']>>(
    async (_target, _source, op) => op,
  )
  const canvasProvider: ExternalMediaProvider = {
    listMedia,
    download,
    publish,
    upload,
    resolveTarget,
  }
  const novelProvider: ExternalMediaProvider = { listMedia, download, replace, resolveTarget }
  const queue = new ProjectQueue()
  const app = new Hono<AuthEnv>()
  app.use('*', async (c, next) => {
    c.set('principal', { id: c.req.header('owner') ?? 'local', role: 'owner' })
    await next()
  })
  app.route(
    '/',
    externalMediaRoutes(
      server.db,
      server.rooms,
      server.assets,
      1024 * 1024,
      {
        'jimeng-novel': novelProvider,
        'jimeng-canvas': canvasProvider,
      },
      queue,
    ),
  )
  const call = (
    op: 'import' | 'import-batch' | 'list' | 'replace' | 'publish' | 'upload' | 'receipts',
    rest: Record<string, unknown> = {},
    owner = 'local',
    signal?: AbortSignal,
  ) =>
    app.request(externalMediaPath(id, op), {
      method: 'POST',
      signal,
      headers: { owner, 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'jimeng-novel',
        target: '1000',
        nodeId: media.nodeId,
        assetId: media.assetId,
        ...rest,
      }),
    })
  return {
    call,
    id,
    doc,
    media,
    download,
    replace,
    publish,
    upload,
    listMedia,
    server,
    queue,
    novelProvider,
  }
}

it('按确切版本导入原生素材，重试只保留一个元素，替换时读取已认证用户的原件', async () => {
  const f = await setup()
  expect(await (await f.call('list')).json()).toEqual([f.media])
  const res = await f.call('import')
  expect(res.status, await res.clone().text()).toBe(201)
  const r = (await res.json()) as { elementId: string; assetId: string }
  expect(f.doc.get(r.elementId)).toMatchObject({ assetId: r.assetId, kind: 'image', name: '开场' })
  const retry = await f.call('import')
  expect(await retry.json()).toEqual(r)
  expect(f.doc.size).toBe(1)
  expect(await (await f.call('replace', { localAssetId: r.assetId })).json()).toEqual({
    assetId: 'new-asset',
  })
})

it('按已核验的空间复用导入，其他团队的同号素材保留独立元素', async () => {
  const f = await setup(async (target) => (target === '1000' ? '7/1000' : target))
  const fromDefault = await f.call('import')
  expect(fromDefault.status).toBe(201)
  const element = await fromDefault.json()
  const sameSpace = await f.call('import', { target: '7/1000' })
  expect(sameSpace.status).toBe(200)
  expect(await sameSpace.json()).toEqual(element)
  const other = await f.call('import', { target: '8/1000' })
  expect(other.status).toBe(201)
  expect(f.download.mock.calls.map(([target]) => target)).toEqual(['7/1000', '7/1000', '8/1000'])
  expect(f.doc.size).toBe(2)
})

it('下载中切换选片时拒绝导入并清理暂存', async () => {
  const f = await setup()
  f.listMedia.mockResolvedValueOnce([f.media]).mockResolvedValueOnce([])
  expect((await f.call('import')).status).toBe(409)
  const file = f.download.mock.calls[0]![2]
  await expect(readFile(file)).rejects.toThrow()
  expect(f.doc.size).toBe(0)
})

it('按所选节点查询素材时只返回这些卡片的版本', async () => {
  const f = await setup()
  const other = { ...f.media, nodeId: '1002', assetId: '2002' }
  f.listMedia.mockResolvedValue([f.media, other])
  const [selected, all] = await Promise.all([
    f.call('list', { nodeIds: [other.nodeId] }),
    f.call('list'),
  ])
  expect(await selected.json()).toEqual([other])
  expect(await all.json()).toEqual([f.media, other])
})

it.each(['audio', 'legacy-audio', 'video'] as const)(
  '在来源卡片原位置挂载可播放的 %s 原件，重复导入不增加卡片',
  async (sample) => {
    const f = await setup()
    const kind = sample === 'video' ? 'video' : 'audio'
    const media: RemoteMedia = {
      ...f.media,
      kind,
      ...(kind === 'audio' && { audioNode: true }),
    }
    f.listMedia.mockResolvedValue([media])
    const text = '原有正文'
    const coords = { x: 153, y: -21, w: 444, h: 150 }
    const localId = createElement(f.doc, {
      ...importCard(sample === 'legacy-audio' ? 'text' : kind, { title: media.title, text }),
      ...coords,
    })
    linkStore(f.server.db, f.id).save({
      canvasId: f.id,
      provider: 'jimeng-novel',
      target: '1000',
      localId,
      remoteId: media.nodeId,
      operationId: 'av-linked',
      baseline: { title: media.title, text },
    })
    const bytes = execFileSync(ffmpegBin(), [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      kind === 'video' ? 'color=c=black:s=32x32:r=4:d=1' : 'sine=frequency=440:duration=1',
      ...(kind === 'video'
        ? ['-c:v', 'h264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']
        : ['-f', 'wav']),
      'pipe:1',
    ])
    f.download.mockImplementation(async (_target, _remote, file) => {
      await writeFile(file, bytes)
      return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    })
    const body = { items: [{ nodeId: media.nodeId, assetId: media.assetId }] }
    const receipt = await f.call('import-batch', body)
    expect(await receipt.json()).toEqual({ imported: 1, reused: 0, failures: [] })
    const el = f.doc.get(localId)!
    expect(el).toMatchObject({ ...coords, kind: kind === 'audio' ? 'audio' : 'node' })
    if (kind === 'audio') expect(el.text).toBe(text)
    expect(elementMedia(el)).toEqual({
      kind,
      assetId: createHash('sha256').update(bytes).digest('hex'),
    })
    expect(await (await f.call('import-batch', body)).json()).toEqual({
      imported: 0,
      reused: 1,
      failures: [],
    })
    expect(f.doc.size).toBe(1)
  },
)

it('批量素材并行下载并挂到来源卡片，重试复用完好的本地文件', async () => {
  const f = await setup()
  const localId = createElement(f.doc, {
    kind: 'node',
    x: 0,
    y: 0,
    w: 320,
    h: 180,
    nodeType: 'plein/image',
    ports: { inputs: [], outputs: [{ id: 'images', label: '图片', type: 'image' }] },
  })
  linkStore(f.server.db, f.id).save({
    canvasId: f.id,
    provider: 'jimeng-novel',
    target: '1000',
    localId,
    remoteId: f.media.nodeId,
    operationId: 'already-linked',
    baseline: { title: f.media.title, text: '' },
  })
  const versions = [f.media, { ...f.media, assetId: '2002' }]
  f.listMedia.mockResolvedValue(versions)
  const download = f.download.getMockImplementation()!
  let release!: () => void
  const overlap = new Promise<void>((resolve) => {
    release = resolve
  })
  f.download.mockImplementation(async (...args) => {
    if (f.download.mock.calls.length === 2) release()
    await overlap
    return download(...args)
  })
  const body = { items: versions.map(({ nodeId, assetId }) => ({ nodeId, assetId })) }
  const receipt = await f.call('import-batch', body)
  expect(receipt.status, await receipt.clone().text()).toBe(200)
  expect(await receipt.json()).toEqual({ imported: 2, reused: 0, failures: [] })
  expect(f.doc.size).toBe(1)
  expect(f.doc.get(localId)?.results?.map((result) => result.port)).toEqual(['images', 'images'])
  expect(f.listMedia).toHaveBeenCalledTimes(2)
  expect(await (await f.call('import-batch', body)).json()).toEqual({
    imported: 0,
    reused: 2,
    failures: [],
  })
  expect(f.download).toHaveBeenCalledTimes(2)
})

it('下载期间单个版本被替换时，批次保留其他已核验素材', async () => {
  const f = await setup()
  const other = { ...f.media, nodeId: '1002', assetId: '2002' }
  f.listMedia.mockResolvedValueOnce([f.media, other]).mockResolvedValueOnce([other])
  const response = await f.call('import-batch', { items: [f.media, other] })
  expect(await response.json()).toMatchObject({
    imported: 1,
    reused: 0,
    failures: [{ nodeId: f.media.nodeId, assetId: f.media.assetId }],
  })
  expect(f.doc.size).toBe(1)
})

it('拒绝伪装为媒体的内容与不匹配的校验回执', async () => {
  const f = await setup()
  f.download.mockImplementationOnce(async (_target, _r, file) => {
    await writeFile(file, '#EXTM3U\nhttps://example.invalid/test\n')
  })
  expect((await f.call('import')).status).toBe(422)
  f.download.mockImplementationOnce(async (_target, _r, file) => {
    await writeFile(file, 'bad')
    return { size: 20, sha256: 'f'.repeat(64) }
  })
  expect((await f.call('import')).status).toBe(422)
  expect(f.doc.size).toBe(0)
})

it('其他所有者或过期的节点选择无法调用下载，也不会触发上传', async () => {
  const f = await setup()
  expect((await f.call('import', {}, 'stranger')).status).toBe(404)
  expect(f.listMedia).not.toHaveBeenCalled()
  expect((await f.call('import', { assetId: 'stale' })).status).toBe(409)
  expect((await f.call('replace', { localAssetId: '0'.repeat(64) })).status).toBe(422)
  expect(f.download).not.toHaveBeenCalled()
  expect(f.replace).not.toHaveBeenCalled()
})

it('上传后回执丢失时复用持久操作身份，再次导出只核验已确认节点', async () => {
  const f = await setup()
  const imported = await f.call('import')
  const { assetId } = (await imported.json()) as { assetId: string }
  const input = {
    provider: 'jimeng-canvas',
    target: '5f2d3acb-ffbd-4b8d-afcd-158617e2da47',
    localAssetId: assetId,
  }
  f.publish.mockRejectedValueOnce(new Error('超时'))
  expect((await f.call('publish', input)).status).toBe(422)
  const op = f.publish.mock.calls[0]![2]
  expect(f.publish.mock.calls[0]![3]).toBe(false)
  for (const completed of [false, true]) {
    const res = await f.call('publish', input)
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await res.json()).toEqual({ nodeId: 'node_published', assetId: op })
    expect(f.publish.mock.calls.at(-1)?.slice(2)).toEqual([
      op,
      completed,
      expect.any(AbortSignal),
      expect.any(Function),
    ])
  }
})

it('发布素材时校验预览确认的解析目标，避免默认空间切换后误发同号项目', async () => {
  const canvasTarget = '5f2d3acb-ffbd-4b8d-afcd-158617e2da47'
  const f = await setup(async (target) => (target === canvasTarget ? '7/' + target : target))
  const imported = await f.call('import')
  const { assetId } = (await imported.json()) as { assetId: string }
  const input = {
    provider: 'jimeng-canvas',
    target: canvasTarget,
    localAssetId: assetId,
    expectTarget: '8/' + canvasTarget,
  }
  expect((await f.call('publish', input)).status).toBe(409)
  expect(f.publish).not.toHaveBeenCalled()
  const ok = await f.call('publish', { ...input, expectTarget: '7/' + canvasTarget })
  expect(ok.status).toBe(200)
  expect(f.publish.mock.calls.at(-1)?.[0]).toBe('7/' + canvasTarget)
})

const exportTarget = {
  provider: 'jimeng-canvas' as const,
  target: '5f2d3acb-ffbd-4b8d-afcd-158617e2da47',
}

it.each(['upload', 'publish'] as const)(
  '排队中的 %s 取消后不调适配器，也不提前放行下一次写入',
  async (action) => {
    const f = await setup()
    const { assetId } = (await (await f.call('import')).json()) as { assetId: string }
    let release!: () => void
    const blocker = new Promise<void>((resolve) => {
      release = resolve
    })
    const active = f.queue.run(exportTarget, () => blocker)
    const run = vi.spyOn(f.queue, 'run')
    const cancel = new AbortController()
    const response = f.call(
      action,
      { ...exportTarget, localAssetId: assetId },
      'local',
      cancel.signal,
    )
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    cancel.abort()
    expect((await response).status).toBe(499)
    const next = vi.fn(async () => {})
    const following = f.queue.run(exportTarget, next)
    await new Promise((resolve) => setImmediate(resolve))
    expect(next).not.toHaveBeenCalled()
    release()
    await Promise.all([active, following])
    expect(next).toHaveBeenCalledTimes(1)
    expect(f.upload).not.toHaveBeenCalled()
    expect(f.publish).not.toHaveBeenCalled()
    expect(await (await f.call('receipts', { localAssetId: assetId })).json()).toEqual([])
  },
)

it('已收到上传身份时即使客户端取消也保留回执，重试仍沿用同一操作 ID', async () => {
  const f = await setup()
  const { assetId } = (await (await f.call('import')).json()) as { assetId: string }
  const input = { ...exportTarget, localAssetId: assetId }
  const cancel = new AbortController()
  f.publish.mockImplementationOnce(
    async (_target, _source, operation, _completed, signal, onUpload) => {
      cancel.abort()
      onUpload!(operation)
      signal!.throwIfAborted()
      throw new Error('未收到取消信号')
    },
  )
  expect((await f.call('publish', input, 'local', cancel.signal)).status).toBe(499)
  const op = f.publish.mock.calls[0]![2]
  expect(await (await f.call('receipts', input)).json()).toMatchObject([{ resourceId: op }])
  const after = new AbortController()
  f.publish.mockImplementationOnce(async (_target, _source, operation) => {
    after.abort()
    return { nodeId: 'node_published', assetId: operation }
  })
  await f.call('publish', input, 'local', after.signal)
  expect(await (await f.call('receipts', input)).json()).toMatchObject([
    { resourceId: op, nodeId: 'node_published' },
  ])
  expect((await f.call('publish', input)).status).toBe(200)
  expect(f.publish.mock.calls.map((call) => call.slice(2, 4))).toEqual([
    [op, false],
    [op, false],
    [op, true],
  ])
})

it('批次复用缓存仍定向二次复核版本，单个读取失败不影响其他已确认条目', async () => {
  const f = await setup()
  const other = { ...f.media, nodeId: '1002', assetId: '2002' }
  const read = vi
    .fn<NonNullable<ExternalMediaProvider['readImportMedia']>>()
    .mockResolvedValue([f.media, other])
  f.novelProvider.readImportMedia = read
  const body = { items: [f.media, other] }
  const batch = async () => (await f.call('import-batch', body)).json()
  expect(await batch()).toEqual({ imported: 2, reused: 0, failures: [] })
  expect(await batch()).toEqual({ imported: 0, reused: 2, failures: [] })
  read
    .mockResolvedValueOnce([f.media, other])
    .mockResolvedValueOnce([{ ...f.media, assetId: 'changed' }, other])
  expect(await batch()).toMatchObject({
    imported: 0,
    reused: 1,
    failures: [{ nodeId: f.media.nodeId, assetId: f.media.assetId }],
  })
  read.mockImplementationOnce(async (_target, _ids, fail) => {
    fail!(other.nodeId, new Error('所选节点不存在'))
    return [f.media]
  })
  expect(await batch()).toMatchObject({
    imported: 0,
    reused: 1,
    failures: [{ nodeId: other.nodeId, message: '所选节点不存在' }],
  })
  expect(f.listMedia).not.toHaveBeenCalled()
  expect(f.download).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenCalledTimes(8)
  expect(read.mock.calls.at(-1)![1]).toEqual([f.media.nodeId])
})
