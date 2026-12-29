import { unlinkSync, utimesSync } from 'node:fs'
import { Readable } from 'node:stream'
import {
  addResults,
  adoptResult,
  appendProductionGoal,
  createDoc,
  createElement,
  emptyProductionGoal,
  productionGoalHeads,
} from '@plein/doc'
import type { ProjectImportPreview, ProjectPackageManifest } from '@plein/protocol'
import { strFromU8, unzipSync } from 'fflate'
import Database from 'better-sqlite3'
import { migrate } from '../storage/migrate'
import { MIGRATIONS } from '../storage/migrations.gen'
import { describe, expect, it, vi } from 'vite-plus/test'
import * as Y from 'yjs'
import type { Server } from '../app'
import { snapshotCredential } from '../sync/snapshot'
import { addNode, bootServer, createCanvas, request, until } from '../testing'
import { sha256 } from '../hash'
import { CheckpointStore } from './store'

describe('检查点迁移和列表', () => {
  it('从旧库升级后再删除源画布，只置空导航外键，仍能确定文档的作用域', () => {
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON')
      const before = MIGRATIONS.findIndex((m) =>
        m.statements.some((s) => s.includes('scope_canvas_id')),
      )
      expect(before).toBeGreaterThan(0)
      migrate(db, MIGRATIONS.slice(0, before))
      db.exec(`
        INSERT INTO projects(id,owner_id,title,created_at,updated_at) VALUES('p','local','项目',1,1);
        INSERT INTO canvases(id,owner_id,project_id,title,created_at,updated_at) VALUES('old','local','p','画布',1,1);
        INSERT INTO canvas_checkpoints(id,owner_id,project_id,source_canvas_id,source_canvas_title,name,state,created_at,content_hash)
          VALUES('cp','local','p','old','画布','版本',X'0000',1,'旧版');
      `)
      migrate(db)
      db.exec("DELETE FROM canvases WHERE id='old'")
      expect(
        db
          .prepare('SELECT source_canvas_id,scope_canvas_id,missing_assets FROM canvas_checkpoints')
          .get(),
      ).toEqual({ source_canvas_id: null, scope_canvas_id: 'old', missing_assets: null })
    } finally {
      db.close()
    }
  })

  it('删除源画布后，原库与迁入的新库均能恢复制作目标并在默认导出中保留固定候选', async () => {
    const { server } = await bootServer()
    const { id: canvasId, doc } = await createCanvas(server)
    const boardId = addNode(doc, 'plein/storyboard', {
      params: { shots: [{ id: 'one', no: 1, description: '镜头' }] },
    })
    const goal = appendProductionGoal(doc, {
      scope: { canvasId, boardId },
      content: { ...emptyProductionGoal(), requirements: '保留字幕' },
      expectedHeads: [],
      userId: 'local',
    })!
    const video = addNode(doc, 'plein/video')
    const assetId = 'a'.repeat(64)
    addResults(
      doc,
      video,
      [
        {
          id: 'picked',
          runId: 'run-picked',
          port: 'video',
          at: 2,
          value: { type: 'video', assetId: 'b'.repeat(64), mime: 'video/mp4' },
        },
        {
          id: 'fixed',
          runId: 'run-fixed',
          port: 'video',
          at: 1,
          value: { type: 'video', assetId, mime: 'video/mp4' },
        },
      ],
      { adopt: false },
    )
    adoptResult(doc, video, 'picked')
    const holder = createElement(doc, { kind: 'video', assetId, x: 0, y: 600, w: 320, h: 180 })
    const selection = {
      canvasId,
      nodeId: video,
      port: 'video',
      resultId: 'fixed',
      runId: 'run-fixed',
    }
    doc.mutable(holder)!.set('videoSegment', {
      version: 1,
      segmentId: 'segment',
      asset: { assetId, kind: 'video' },
      duration: 3,
      selection,
    })
    const saved = server.checkpoints.create('local', canvasId, {
      name: '初版',
      expectedSnapshot: snapshotCredential(doc.ydoc),
    })
    doc.destroy()
    expect((await request(server, `/api/canvases/${canvasId}`, { method: 'DELETE' })).status).toBe(
      204,
    )

    async function restoreAndExport(target: Server) {
      const [item] = target.checkpoints.list('local', saved.projectId, { limit: 1 }).items
      expect(item!.sourceCanvasId).toBeNull()
      const restored = target.checkpoints.restore('local', item!.id)
      const reopened = createDoc(target.rooms.get(restored.canvasId).doc, { schedule: () => {} })
      const heads = productionGoalHeads(reopened.get(boardId), {
        boardId,
        canvasId: restored.canvasId,
      })
      expect(heads.map((h) => h.snapshot)).toEqual([goal.snapshot])
      const result = reopened.get(video)!.results!.find((r) => r.id === 'fixed')!
      expect(reopened.get(holder)!.videoSegment).toMatchObject({
        selection,
        localSelection: { ...selection, canvasId: restored.canvasId, runId: result.runId },
      })
      reopened.destroy()
      const download = await request(target, `/api/projects/${saved.projectId}/package`)
      expect(download.status).toBe(200)
      const bytes = await download.arrayBuffer()
      const files = unzipSync(new Uint8Array(bytes))
      const manifest = JSON.parse(strFromU8(files['manifest.json']!)) as ProjectPackageManifest
      expect(manifest.checkpoints[0]).toMatchObject({
        sourceCanvasId: null,
        scopeCanvasId: canvasId,
      })
      const file = manifest.canvases.find((c) => c.id === restored.canvasId)!.file
      const ydoc = new Y.Doc()
      Y.applyUpdate(ydoc, files[file.path]!)
      const packed = createDoc(ydoc)
      expect(
        packed
          .get(video)!
          .results!.map((r) => r.id)
          .sort(),
      ).toEqual(['fixed', 'picked'])
      packed.destroy()
      ydoc.destroy()
      return bytes
    }
    const bytes = await restoreAndExport(server)
    const target = (await bootServer()).server
    const inspect = await request(target, '/api/project-imports', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    })
    expect(inspect.status).toBe(201)
    const { token } = (await inspect.json()) as ProjectImportPreview
    expect(
      (await request(target, `/api/project-imports/${token}`, { method: 'POST' })).status,
    ).toBe(201)
    await restoreAndExport(target)
  })

  it('50 份各含 500 张共用图的版本整页只检查一次文件，兼容旧索引与显式缺失', async () => {
    const { server } = await bootServer()
    const { id, doc } = await createCanvas(server)
    const asset = await server.assets.ingest(
      'local',
      Readable.from(['<svg xmlns="http://www.w3.org/2000/svg"/>']),
      { mime: 'image/svg+xml', name: '共用图' },
    )
    const missing = '1'.repeat(64)
    doc.ydoc.transact(() => {
      for (let i = 0; i <= 500; i++)
        createElement(doc, {
          kind: 'image',
          assetId: i ? asset.id : missing,
          x: i,
          y: 0,
          w: 10,
          h: 10,
        })
    })
    const get = vi.spyOn(server.assets, 'get')
    const saved = server.checkpoints.create('local', id, {
      name: '一版',
      expectedSnapshot: snapshotCredential(doc.ydoc),
    })
    expect(get).toHaveBeenCalledTimes(2)
    const store = new CheckpointStore(server.db)
    const row = store.row('local', saved.id)!
    for (let i = 1; i < 50; i++) store.insert({ ...row, id: 'test-' + i }, [asset.id])
    const path = vi.spyOn(server.assets, 'originalPath')
    get.mockClear()
    const list = () => server.checkpoints.list('local', saved.projectId, { limit: 50 }).items
    const page = list()
    expect(page).toHaveLength(50)
    expect(page.every((cp) => cp.assets === 1 && cp.missingAssets.join() === missing)).toBe(true)
    expect(get).not.toHaveBeenCalled()
    expect(path).toHaveBeenCalledTimes(1)
    unlinkSync(server.assets.originalPath(asset.id))
    server.db.$client
      .prepare('UPDATE canvas_checkpoints SET missing_assets=NULL WHERE id=?')
      .run(saved.id)
    expect(
      list().every(
        (cp) => cp.missingAssets.includes(missing) && cp.missingAssets.includes(asset.id),
      ),
    ).toBe(true)
    expect(store.row('local', saved.id)!.missing_assets).toEqual(JSON.stringify([missing]))
    doc.destroy()
  })

  it('缺图补回后立即显示画布和检查点来源，删源后仍可按项目检索、清理保护和导出', async () => {
    const { server } = await bootServer()
    await until(() => server.mediaIndex.ready)
    const { id: canvasId, doc } = await createCanvas(server)
    const bytes = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    const id = sha256(bytes)
    const upload = (owner: string) =>
      server.assets.ingest(owner, Readable.from([bytes]), {
        mime: 'image/svg+xml',
        name: '补回.svg',
      })
    await upload('other')
    createElement(doc, { kind: 'image', assetId: id, x: 0, y: 0, w: 16, h: 16 })
    const saved = server.checkpoints.create('local', canvasId, {
      name: '缺图时保存',
      expectedSnapshot: snapshotCredential(doc.ydoc),
    })
    expect(saved.missingAssets).toEqual([id])
    const list = () =>
      server.mediaIndex.list('local', { q: '', limit: 10, projectId: saved.projectId }).items
    expect(list()).toEqual([])
    expect(server.mediaIndex.sources('other', id, { limit: 10 }).items).toEqual([])
    expect((await request(server, `/api/assets/${id}/sources`)).status).toBe(404)
    await upload('local')
    expect(list()).toMatchObject([
      {
        id,
        sourceCount: 2,
        sources: [
          { type: 'canvas', id: canvasId },
          { type: 'checkpoint', id: saved.id },
        ],
      },
    ])
    doc.destroy()
    expect((await request(server, `/api/canvases/${canvasId}`, { method: 'DELETE' })).status).toBe(
      204,
    )
    const onlyCheckpoint = [{ id, sourceCount: 1, sources: [{ type: 'checkpoint', id: saved.id }] }]
    expect(list()).toMatchObject(onlyCheckpoint)
    // 旧库尚未回填缺失清单，重建无需先访问检查点详情。
    server.db.$client
      .prepare('UPDATE canvas_checkpoints SET missing_assets=NULL WHERE id=?')
      .run(saved.id)
    await server.mediaIndex.rebuild()
    expect(list()).toMatchObject(onlyCheckpoint)
    expect(server.checkpoints.list('local', saved.projectId, { limit: 1 }).items).toMatchObject([
      { assets: 1, missingAssets: [] },
    ])
    server.db.$client.prepare('UPDATE assets SET created_at=0 WHERE id=?').run(id)
    utimesSync(server.assets.originalPath(id), 0, 0)
    expect((await server.maintenance!.preview()).assets).toBe(0)
    const bundle = await request(server, `/api/projects/${saved.projectId}/package`)
    expect(bundle.status).toBe(200)
    const files = unzipSync(new Uint8Array(await bundle.arrayBuffer()))
    const manifest = JSON.parse(strFromU8(files['manifest.json']!)) as ProjectPackageManifest
    expect(manifest.assets).toMatchObject([{ id }])
    expect(strFromU8(files[manifest.assets[0]!.file.path]!)).toBe(bytes)
    server.checkpoints.remove('local', saved.id)
    expect(list()).toEqual([])
    expect((await server.maintenance!.preview()).assets).toBe(1)
  })

  it('一条状态损坏仍能翻页、预览、恢复及删除，坏条目单独返回原因', async () => {
    const { server } = await bootServer()
    const { id, doc } = await createCanvas(server)
    addNode(doc, 'plein/chat')
    const expectedSnapshot = snapshotCredential(doc.ydoc)
    const save = (name: string) =>
      server.checkpoints.create('local', id, { name, expectedSnapshot })
    save('第一版')
    save('第二版')
    const bad = save('损坏')
    server.db.$client
      .prepare(
        'UPDATE canvas_checkpoints SET state=substr(state,1,3),created_at=created_at+10 WHERE id=?',
      )
      .run(bad.id)
    const first = server.checkpoints.list('local', bad.projectId, { limit: 2 })
    expect(first.items[0]!.id).toBe(bad.id)
    expect(first.nextCursor).toBeTruthy()
    const last = server.checkpoints.list('local', bad.projectId, {
      limit: 2,
      cursor: first.nextCursor!,
    })
    expect(last.items).toHaveLength(1)
    expect(server.checkpoints.detail('local', first.items[1]!.id).state).toBeTruthy()
    expect(server.checkpoints.restore('local', last.items[0]!.id).canvasId).toBeTruthy()
    const path = `/api/checkpoints/${bad.id}`
    const response = await request(server, path)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'invalid',
      message: expect.stringContaining('损坏'),
    })
    expect(() => server.checkpoints.restore('local', bad.id)).toThrow('损坏')
    const brokenExport = await request(server, `/api/projects/${bad.projectId}/package`)
    expect(brokenExport.status).toBe(422)
    expect(await brokenExport.text()).toContain('检查点「损坏」')
    expect((await request(server, path, { method: 'DELETE' })).status).toBe(204)
    doc.destroy()
  })
})
