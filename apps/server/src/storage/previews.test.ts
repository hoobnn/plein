import { createDoc, createElement } from '@plein/doc'
import { API, type Project } from '@plein/protocol'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { expect, it } from 'vite-plus/test'
import * as Y from 'yjs'
import type { AuthEnv } from '../auth'
import { createMediaIndex } from '../media-index/service'
import { projectRoutes } from '../projects/routes'
import { Rooms, sqliteDocStore } from '../sync/rooms'
import { deleteCanvas, insertCanvas, insertProject } from './canvases'
import { wrapDb } from './db'
import { previewer } from './previews'

it('旧库首页分批补算文本画布，重建服务后只读项目和预览摘要', { timeout: 20_000 }, async () => {
  const queries: string[] = []
  const db = wrapDb(
    new Database(':memory:', {
      verbose: (sql) => {
        if (typeof sql === 'string' && /^\s*select\b/i.test(sql)) queries.push(sql)
      },
    }),
  )
  const rooms = new Rooms(sqliteDocStore(db))
  const media = createMediaIndex({ db, rooms })
  const ydoc = new Y.Doc()
  const doc = createDoc(ydoc, { schedule: () => {} })
  try {
    for (let i = 0; i < 60; i++)
      createElement(doc, {
        kind: 'node',
        nodeType: 'plein/text',
        nodeVersion: 1,
        params: { text: '剧本' },
        x: i * 5,
        y: 0,
        w: 100,
        h: 30,
      })
    const data = Buffer.from(Y.encodeStateAsUpdate(ydoc))
    const insert = db.$client.prepare(
      'INSERT INTO doc_updates(canvas_id,data,created_at) VALUES(?,?,1)',
    )
    db.$client.transaction(() => {
      for (let i = 0; i < 100; i++) {
        const project = insertProject(db, 'local', String(i))
        for (let j = 0; j < 5; j++) insert.run(insertCanvas(db, 'local', project, String(j)), data)
      }
    })()
    const request = () => {
      const app = new Hono<AuthEnv>()
      app.use('*', async (c, next) => {
        c.set('principal', { id: 'local', role: 'owner' })
        await next()
      })
      app.route('/', projectRoutes(db, rooms, previewer(db), media))
      queries.length = 0
      return app.request(API.projects)
    }
    let yielded = false
    setImmediate(() => {
      yielded = true
    })
    const response = await request()
    expect(response.status).toBe(200)
    expect(yielded).toBe(true)
    const projects = (await response.json()) as Project[]
    expect(projects).toHaveLength(100)
    expect(projects.every((project) => project.covers?.length === 0)).toBe(true)
    expect(queries.length).toBeLessThan(25)
    expect(
      db.$client.prepare('SELECT count(*) FROM canvas_previews WHERE elements=60').pluck().get(),
    ).toBe(500)
    const warm = await request()
    expect(await warm.json()).toEqual(projects)
    expect(queries).toHaveLength(2)
  } finally {
    doc.destroy()
    ydoc.destroy()
    media.close()
    rooms.closeAll()
    db.$client.close()
  }
})

it('持久化和压缩更新摘要，首页按画布新旧去重，仅使用当前所有者的可用衍生图', async () => {
  const db = wrapDb(new Database(':memory:'))
  const rooms = new Rooms(sqliteDocStore(db))
  const project = insertProject(db, 'local', '项目')
  const a = insertCanvas(db, 'local', project, 'A')
  const b = insertCanvas(db, 'local', project, 'B')
  const preview = previewer(db)
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => c.repeat(64))
  const insert = db.$client
    .prepare(`INSERT INTO assets(id,owner_id,kind,mime,name,size,variants,created_at)
      VALUES(?,?,'image','image/png','封面',1,?,1)`)
  const add = (id: string, entries: number[]) => {
    rooms.withDoc(id, (doc) => {
      for (const index of entries)
        createElement(doc, { kind: 'image', assetId: ids[index], x: 0, y: 0, w: 10, h: 10 })
    })
    rooms.get(id).flush()
  }
  try {
    for (const [i, id] of ids.entries())
      insert.run(
        id,
        i === 5 ? 'other' : 'local',
        JSON.stringify(i === 1 ? ['poster'] : ['thumb-1024']),
      )
    add(a, [0, 1, 2, 3, 4])
    add(b, [5, 1])
    add(b, [3])
    rooms.closeAll()
    db.$client.prepare('UPDATE canvases SET updated_at = CASE id WHEN ? THEN 1 ELSE 2 END').run(a)
    expect(
      db.$client
        .prepare(
          'SELECT count(*) FROM canvas_previews p WHERE p.update_id=(SELECT MAX(id) FROM doc_updates WHERE canvas_id=p.canvas_id)',
        )
        .pluck()
        .get(),
    ).toBe(2)
    const url = (i: number) => API.assetVariant(ids[i]!, i === 1 ? 'poster' : 'thumb-1024')
    expect((await preview.projectCovers('local')).get(project)).toEqual([
      url(1),
      url(3),
      url(0),
      url(2),
    ])
    expect(await preview.canvases('local', project)).toMatchObject([
      { id: b, elements: 3, covers: [url(1), url(3)] },
      { id: a, elements: 5, covers: [url(0), url(1), url(2), url(3)] },
    ])
    db.$client.prepare("UPDATE assets SET variants='[]' WHERE id=?").run(ids[1])
    expect((await preview.projectCovers('local')).get(project)).toEqual([
      url(3),
      url(0),
      url(2),
      url(4),
    ])
    db.$client.prepare("UPDATE canvas_previews SET asset_ids='invalid' WHERE canvas_id=?").run(b)
    expect((await preview.canvases('local', project))[0]).toMatchObject({
      elements: 3,
      covers: [url(3)],
    })
    deleteCanvas(db, 'local', b)
    expect(db.$client.prepare('SELECT count(*) FROM canvas_previews').pluck().get()).toBe(1)
  } finally {
    rooms.closeAll()
    db.$client.close()
  }
})
