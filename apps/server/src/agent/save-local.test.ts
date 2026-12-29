import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it } from 'vite-plus/test'
import { bootServer, createCanvas, tempDir } from '../testing'
import { TurnExecution } from './execution'
import { serverContext } from './tool-registry'
import { deliverFile } from './tools-files'

it.each(['asset', 'proxy'] as const)('并行保存同名 %s 文件不删除已发布的副本', async (kind) => {
  const root = tempDir()
  const { server } = await bootServer({ env: { PLEIN_IMPORT_ROOTS: root } })
  const { id: canvasId } = await createCanvas(server)
  const data = Buffer.alloc(1024, 5)
  const asset = await server.assets.ingest('local', Readable.from([data]), {
    name: 'source.bin',
    mime: 'application/octet-stream',
  })
  const ctx = serverContext({
    canvasId,
    ownerId: 'local',
    rooms: server.rooms,
    runs: server.runs,
    host: server.plugins,
    assets: server.assets,
    files: server.files,
    canvasApi: async () => new Response(new Uint8Array(data)),
  })
  const file = join(root, 'export.bin')
  const save = () =>
    deliverFile(
      ctx,
      kind === 'asset'
        ? { kind, assetId: asset.id }
        : { kind, path: '/api/media/sequence-export/abc-123' },
      { name: 'export.bin' },
      file,
    )
  const results = await Promise.allSettled([save(), save()])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const failure = results.find((r) => r.status === 'rejected')
  expect(failure?.reason.message).toContain('已存在')
  expect(await readFile(file)).toEqual(data)
  expect(await readdir(root)).toEqual(['export.bin'])
})

it('代理文件下载期间停止，只清理临时文件，不发布到用户路径', async () => {
  const root = tempDir()
  const { server } = await bootServer({ env: { PLEIN_IMPORT_ROOTS: root } })
  const { id: canvasId } = await createCanvas(server)
  const execution = new TurnExecution(
    'turn',
    () => true,
    () => {},
  )
  let ready!: () => void
  const reading = new Promise<void>((resolve) => {
    ready = resolve
  })
  let finish!: () => void
  const ctx = serverContext({
    canvasId,
    ownerId: 'local',
    rooms: server.rooms,
    runs: server.runs,
    host: server.plugins,
    assets: server.assets,
    files: server.files,
    execution,
    canvasApi: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(64))
            finish = () => controller.close()
            ready()
          },
        }),
      ),
  })
  const result = deliverFile(
    ctx,
    { kind: 'proxy', path: '/api/media/sequence-export/abc-123' },
    { name: 'export.bin' },
    join(root, 'export.bin'),
  )
  await reading
  execution.close('stopped')
  finish()
  await expect(result).rejects.toThrow(/abort|turn_closed/i)
  expect(await readdir(root)).toEqual([])
})
