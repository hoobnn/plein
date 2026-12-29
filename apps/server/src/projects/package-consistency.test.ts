import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { addResults, createDoc, createElement } from '@plein/doc'
import { solidPng } from '@plein/providers/testing'
import { strFromU8 } from 'fflate'
import { expect, it, vi } from 'vite-plus/test'
import * as Y from 'yjs'
import { JobStore } from '../runs/store'
import * as files from '../maintenance/files'
import {
  insertCanvas,
  insertProjectWithCanvas,
  listCanvases,
  updateProjectTitle,
} from '../storage/canvases'
import { addNode, bootServer, request, tempDir, until } from '../testing'
import { writeProjectDirectory } from './directory-files'
import { exportProject, planExport } from './package-export'
import { commitImport, discardImport, inspectPackage } from './package-import'
import { getPending, PENDING_TTL, takePending } from './package-staging'

async function setup() {
  const { server, dataDir } = await bootServer()
  const projectId = insertProjectWithCanvas(server.db, 'local', '迁移')
  const canvasId = listCanvases(server.db, 'local', projectId)[0]!.id
  const deps = {
    db: server.db,
    rooms: server.rooms,
    assets: server.assets,
    host: server.plugins,
    dataDir,
    mediaIndex: server.mediaIndex,
  }
  async function inspect(id = projectId) {
    const download = await exportProject(deps, 'local', id, 'current')
    return inspectPackage(deps, 'local', download!.stream)
  }
  async function image() {
    const bytes = solidPng(16, 16, [64, 32, 128])
    const asset = await server.assets.ingest('local', Readable.from([bytes]), {
      name: '原图.png',
      mime: 'image/png',
    })
    const doc = createDoc(server.rooms.get(canvasId).doc, { schedule: () => {} })
    createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 16, h: 16 })
    doc.destroy()
    return { bytes, path: server.assets.originalPath(asset.id) }
  }
  return { server, projectId, canvasId, deps, inspect, image }
}

it('原件截断或等长损坏都在下载前报告具体素材，修复后项目包可以往返', async () => {
  const s = await setup()
  const { path, bytes } = await s.image()
  const changed = Buffer.from(bytes)
  changed[0] = changed[0]! ^ 1
  for (const broken of [changed, bytes.subarray(0, 10)]) {
    writeFileSync(path, broken)
    for (const suffix of ['/summary', '']) {
      const response = await request(s.server, `/api/projects/${s.projectId}/package${suffix}`)
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({
        error: 'hash_mismatch',
        message: expect.stringMatching(/原图.png.*重新上传/),
      })
    }
  }
  writeFileSync(path, bytes)
  const preview = await s.inspect()
  expect(preview.counts.assets).toBe(1)
  expect(await commitImport(s.deps, 'local', preview.token)).toBeTruthy()
})

it('预检与实际写包之间原件发生等长变化时，中断输出而不生成完整压缩包', async () => {
  const s = await setup()
  const { path, bytes } = await s.image()
  const hashFile = files.hashFile
  const verify = vi.spyOn(files, 'hashFile').mockImplementationOnce(async (file) => {
    const hash = await hashFile(file)
    writeFileSync(path, Buffer.alloc(bytes.length))
    return hash
  })
  try {
    const download = await exportProject(s.deps, 'local', s.projectId, 'current')
    await expect(download!.stream.toArray()).rejects.toMatchObject({ code: 'hash_mismatch' })
  } finally {
    verify.mockRestore()
  }
})

it('任务在首个异步文件操作期间完成，画布与历史均保持导出开始时的版本', async () => {
  const s = await setup()
  await s.image()
  const doc = createDoc(s.server.rooms.get(s.canvasId).doc, { schedule: () => {} })
  const nodeId = addNode(doc, 'plein/chat')
  const id = 'working'
  const jobs = new JobStore(s.server.db)
  jobs.insert({ id, nodeId, ownerId: 'local', canvasId: s.canvasId, nodeType: 'plein/chat' })
  jobs.update(id, { status: 'running' })
  doc.mutable(nodeId)!.set('run', { id, status: 'running', at: 1 })
  const pending = planExport(s.deps, 'local', s.projectId, 'all')
  jobs.update(id, { status: 'succeeded', finished_at: Date.now() })
  doc.mutable(nodeId)!.set('run', { id, status: 'succeeded', at: 2 })
  addResults(doc, nodeId, [
    { id: 'fresh', runId: id, at: 2, port: 'text', value: { type: 'text', text: '结果' } },
  ])
  const plan = (await pending)!
  const history = JSON.parse(strFromU8(plan.blobs.get(plan.manifest.history!.path)!))
  expect(history).toMatchObject([{ id, status: 'canceled' }])
  const ydoc = new Y.Doc()
  Y.applyUpdate(ydoc, plan.blobs.get(plan.manifest.canvases[0]!.file.path)!)
  const snapshot = createDoc(ydoc)
  expect(snapshot.get(nodeId)!.run).toMatchObject({ id, status: 'canceled' })
  expect(snapshot.get(nodeId)!.results ?? []).toHaveLength(0)
  snapshot.destroy()
  ydoc.destroy()
  doc.destroy()
})

it('1000 张画布可通过预检，1001 张时不下载无效项目包也不覆盖旧目录', async () => {
  const s = await setup()
  const path = await realpath(tempDir())
  const binding = await writeProjectDirectory(s.deps, 'local', s.projectId, path)
  const manifest = () => readFileSync(join(path, 'Plein', 'manifest.json'), 'utf8')
  const old = manifest()
  s.server.db.transaction((tx) => {
    for (let i = 1; i < 1000; i++) insertCanvas(tx, 'local', s.projectId, '第' + (i + 1) + '张')
  })
  const ok = await s.inspect()
  expect(ok.counts.canvases).toBe(1000)
  await discardImport('local', ok.token)
  insertCanvas(s.server.db, 'local', s.projectId, '超限')
  const result = await request(s.server, `/api/projects/${s.projectId}/package`)
  expect(result.status).toBe(422)
  expect(await result.text()).toMatch(/1001.*1000/)
  await expect(writeProjectDirectory(s.deps, 'local', s.projectId, path, binding)).rejects.toThrow(
    /1001.*1000/,
  )
  expect(manifest()).toBe(old)
}, 30000)

it('副本标题在 200 字符内保留完整后缀，临界位置不切断代理对并可再次迁移', async () => {
  const s = await setup()
  for (const title of [196, 197, 198, 199, 200]
    .map((n) => '名'.repeat(n))
    .concat('名'.repeat(195) + '🎬')) {
    updateProjectTitle(s.server.db, 'local', s.projectId, title)
    const preview = await s.inspect()
    const copy = (await commitImport(s.deps, 'local', preview.token))!
    expect(copy.title).toBe('名'.repeat(title.endsWith('🎬') ? 195 : 196) + '（副本）')
    const next = await s.inspect(copy.projectId)
    expect(next.title).toBe(copy.title)
    await discardImport('local', next.token)
  }
})

it('预检到期自动回收，取消、超时确认立即释放，已取走的暂存由正在导入的任务管理', async () => {
  const s = await setup()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const idle = await s.inspect()
    const expired = await s.inspect()
    const canceled = await s.inspect()
    const active = await s.inspect()
    const idleDir = getPending(idle.token)!.dir
    const expiredDir = getPending(expired.token)!.dir
    const canceledDir = getPending(canceled.token)!.dir
    expect(await discardImport('local', canceled.token)).toBe(true)
    expect(getPending(canceled.token)).toBeUndefined()
    expect(existsSync(canceledDir)).toBe(false)
    const running = takePending(active.token)!
    vi.setSystemTime(expired.expiresAt)
    expect(await commitImport(s.deps, 'local', expired.token)).toBeNull()
    expect(getPending(expired.token)).toBeUndefined()
    expect(existsSync(expiredDir)).toBe(false)
    await vi.advanceTimersByTimeAsync(PENDING_TTL)
    expect(getPending(idle.token)).toBeUndefined()
    expect(existsSync(running.dir)).toBe(true)
    vi.useRealTimers()
    await until(() => !existsSync(idleDir))
  } finally {
    vi.useRealTimers()
  }
})
