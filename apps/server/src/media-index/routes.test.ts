import { Readable } from 'node:stream'
import { createDoc, createElement, deleteElements } from '@plein/doc'
import { Hono } from 'hono'
import { describe, expect, it, onTestFinished } from 'vite-plus/test'
import type { AuthEnv } from '../auth'
import { insertCanvas, insertProject } from '../storage/canvases'
import { bootServer, createCanvas, request, until } from '../testing'
import { MediaIndexError, createMediaIndex, type MediaIndex } from './service'
import { mediaLibraryRoutes } from './routes'

/** 素材检索的 HTTP 合同：分页游标、筛选条件、来源投影与定位判定。 */
async function setup() {
  const s = await bootServer()
  await until(() => s.server.mediaIndex.ready)
  const { id: canvasId, doc } = await createCanvas(s.server)
  const canvas = s.server.db.$client.prepare('SELECT * FROM canvases WHERE id=?').get(canvasId) as {
    project_id: string
  }
  const index = createMediaIndex({ db: s.server.db, rooms: s.server.rooms })
  index.install()
  await index.rebuild()
  onTestFinished(() => index.close())

  const app = new Hono<AuthEnv>()
  app.use('*', async (c, next) => {
    c.set('principal', { id: c.req.header('x-owner') ?? 'local', role: 'owner' })
    await next()
  })
  app.route('/', mediaLibraryRoutes(index))

  const asset = async (name: string) =>
    s.server.assets.ingest(
      'local',
      Readable.from([`<svg xmlns="http://www.w3.org/2000/svg"><title>${name}</title></svg>`]),
      { mime: 'image/svg+xml', name },
    )
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await app.request(path, init)
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : undefined }
  }
  return { ...s, canvasId, projectId: canvas.project_id, doc, index, app, asset, call }
}

describe('素材检索的合同', () => {
  it('分页游标无效时说明要重新读取首页，好游标能接着取下一页', async () => {
    const s = await setup()
    await s.asset('一号')
    await s.asset('二号')
    const page = await s.call('/api/assets?limit=1')
    expect(page.status).toBe(200)
    expect(page.body.items).toHaveLength(1)
    const cursor = page.body.nextCursor as string
    expect(cursor).toBeTruthy()

    const next = await s.call(`/api/assets?limit=1&cursor=${encodeURIComponent(cursor)}`)
    expect(next.status).toBe(200)
    expect(next.body.items).toHaveLength(1)
    expect(next.body.items[0].id).not.toBe(page.body.items[0].id)

    const bad = await s.call('/api/assets?limit=1&cursor=bad-cursor')
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: 'invalid' })
    expect(bad.body.message).toContain('分页游标无效')
    // 坏游标不影响重读首页
    const again = await s.call('/api/assets?limit=1')
    expect(again.status).toBe(200)
    expect(again.body.items).toHaveLength(1)
    expect(again.body.nextCursor).toBeTruthy()
  })

  it('换了筛选条件后旧游标不再适用，避免跳过或重复素材', async () => {
    const s = await setup()
    await s.asset('第一张')
    await s.asset('第二张')
    const page = await s.call('/api/assets?limit=1')
    const cursor = page.body.nextCursor as string
    const changed = await s.call(
      `/api/assets?limit=1&kind=image&cursor=${encodeURIComponent(cursor)}`,
    )
    expect(changed.status).toBe(400)
    expect(changed.body.error).toBe('invalid')
  })

  it('来源游标无效时说明要重新读取来源', async () => {
    const s = await setup()
    const a = await s.asset('来源游标素材')
    const nodeId = createElement(s.doc, {
      kind: 'image',
      assetId: a.id,
      x: 0,
      y: 0,
      w: 10,
      h: 10,
    })
    s.index.refreshCanvas(s.canvasId)
    const bad = await s.call(`/api/assets/${a.id}/sources?cursor=bad-cursor`)
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: 'invalid' })
    // 有效来源仍然可读
    const good = await s.call(`/api/assets/${a.id}/sources`)
    expect(good.status).toBe(200)
    expect(good.body.items).toEqual([
      expect.objectContaining({ type: 'canvas', nodeId, locatable: true }),
    ])
  })

  it('搜索按字面匹配，% 与 _ 不当通配符', async () => {
    const s = await setup()
    await s.asset('边界_100%')
    await s.asset('边界AB杯子')
    const literal = await s.call('/api/assets?q=' + encodeURIComponent('边界_100%'))
    expect(literal.status).toBe(200)
    expect(literal.body.items.map((item: { name: string }) => item.name)).toEqual(['边界_100%'])

    const wildcard = await s.call('/api/assets?q=' + encodeURIComponent('边界_'))
    expect(wildcard.body.items.map((item: { name: string }) => item.name)).toEqual(['边界_100%'])
  })

  it('生成的素材用镜头内容命名，可以按内容、主体和项目搜索；导入的保留文件名', async () => {
    const s = await setup()
    const generated = await s.asset('image')
    const imported = await s.asset('外景参考.png')
    const board = createElement(s.doc, {
      kind: 'node',
      nodeType: 'plein/storyboard',
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      params: { shots: [{ id: 'a' }, { id: 'b', description: '豆豆伸手去拿饼干' }] },
    })
    createElement(s.doc, {
      kind: 'image',
      assetId: generated.id,
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      params: { source: { storyboard: board, shot: 'b', role: 'image' } },
    })
    s.index.refreshCanvas(s.canvasId)
    const titles = async (q: string) =>
      (await s.call(`/api/assets?q=${encodeURIComponent(q)}`)).body.items.map(
        (item: { title: string }) => item.title,
      )
    expect(await titles('豆豆 饼干')).toEqual(['镜头 2 画面 · 豆豆伸手去拿饼干'])
    expect(await titles('豆豆 雨夜')).toEqual([])
    expect(await titles('外景')).toEqual([imported.name])
    const adopted = await s.call('/api/assets?adopted=1')
    expect(adopted.body.items.map((item: { id: string }) => item.id)).toEqual([generated.id])
  })

  it('来源列出定位判定：画布节点还在时可定位，节点删掉后不再声称可定位', async () => {
    const s = await setup()
    const a = await s.asset('可定位素材')
    const nodeId = createElement(s.doc, {
      kind: 'image',
      assetId: a.id,
      x: 0,
      y: 0,
      w: 10,
      h: 10,
    })
    s.index.refreshCanvas(s.canvasId)
    const before = await s.call(`/api/assets/${a.id}/sources`)
    expect(before.status).toBe(200)
    expect(before.body.items).toEqual([
      expect.objectContaining({ type: 'canvas', canvasId: s.canvasId, nodeId, locatable: true }),
    ])

    deleteElements(s.doc, [nodeId])
    s.index.refreshCanvas(s.canvasId)
    const after = await s.call(`/api/assets/${a.id}/sources`)
    expect(after.status).toBe(200)
    // 节点删掉后不再有这条来源，不会把已经不存在的位置说成可定位
    expect(after.body.items).toEqual([])
  })

  it('别人的素材与项目都不出现在检索结果里', async () => {
    const s = await setup()
    await s.asset('本地素材')
    const other = await s.call('/api/assets', { headers: { 'x-owner': 'other' } })
    expect(other.body.items).toEqual([])

    const project = await s.call('/api/assets?projectId=' + s.projectId, {
      headers: { 'x-owner': 'other' },
    })
    expect(project.status).toBe(404)
    expect(project.body.error).toBe('not_found')
  })

  it('删除的素材不再列出，可以恢复；重新导入相同内容也会恢复', async () => {
    const s = await setup()
    const a = await s.asset('误传素材')
    const ids = async (query = '') =>
      (await s.call(`/api/assets${query}`)).body.items.map((item: { id: string }) => item.id)
    const remove = (removed: boolean) =>
      s.call('/api/assets/removal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [a.id], removed }),
      })
    expect((await remove(true)).status).toBe(204)
    expect(await ids()).not.toContain(a.id)
    expect(await ids('?removed=1')).toEqual([a.id])
    await remove(false)
    expect(await ids()).toContain(a.id)
    await remove(true)
    await s.asset('误传素材')
    expect(await ids()).toContain(a.id)
  })

  it('一份素材被多个项目引用时，每个项目都能检索到它', async () => {
    const s = await setup()
    const a = await s.asset('跨项目素材')
    createElement(s.doc, { kind: 'image', assetId: a.id, x: 0, y: 0, w: 10, h: 10 })
    s.index.refreshCanvas(s.canvasId)

    // 另一个项目里的画布也引用同一份素材
    const other = await createCanvas(s.server)
    const otherRow = s.server.db.$client
      .prepare('SELECT project_id FROM canvases WHERE id=?')
      .get(other.id) as { project_id: string }
    expect(otherRow.project_id).not.toBe(s.projectId)
    createElement(other.doc, { kind: 'image', assetId: a.id, x: 0, y: 0, w: 10, h: 10 })
    s.index.refreshCanvas(other.id)

    const first = await s.call(`/api/assets?projectId=${s.projectId}`)
    expect(first.status).toBe(200)
    expect(first.body.items.map((item: { id: string }) => item.id)).toContain(a.id)

    const second = await s.call(`/api/assets?projectId=${otherRow.project_id}`)
    expect(second.status).toBe(200)
    expect(second.body.items.map((item: { id: string }) => item.id)).toContain(a.id)
  })

  it('项目和采用条件必须命中同一条来源', async () => {
    const s = await setup()
    const x = await s.asset('甲')
    const y = await s.asset('乙')
    const other = await createCanvas(s.server)
    const project = s.server.db.$client
      .prepare('SELECT project_id FROM canvases WHERE id=?')
      .get(other.id) as { project_id: string }
    for (const [doc, adopted] of [
      [s.doc, x.id],
      [other.doc, y.id],
    ] as const)
      createElement(doc, {
        kind: 'node',
        nodeType: 'plein/image',
        x: 0,
        y: 0,
        w: 10,
        h: 10,
        results: [x, y].map((a) => ({
          id: a.id,
          runId: a.id,
          port: 'image',
          at: 1,
          value: { type: 'image', assetId: a.id, kind: 'image' },
        })),
        adopted,
      })
    const ids = (projectId?: string) =>
      s.index.list('local', { projectId, adopted: '1', q: '', limit: 10 }).items.map((a) => a.id)
    expect(ids(s.projectId)).toEqual([x.id])
    expect(ids(project.project_id)).toEqual([y.id])
    expect(ids().sort()).toEqual([x.id, y.id].sort())
  })

  it('撤销只反转实际改动的素材，重复请求不计入变更', async () => {
    const s = await setup()
    const a = await s.asset('已显示')
    const b = await s.asset('已删除')
    const change = async (ids: string[], removed: boolean) => {
      const response = await s.call('/api/assets/removal', {
        method: 'POST',
        body: JSON.stringify({ ids, removed, returnChanged: true }),
      })
      expect(response.status).toBe(200)
      return response.body.ids as string[]
    }
    expect(await change([b.id], true)).toEqual([b.id])
    const changed = await change([a.id, b.id], false)
    expect(changed).toEqual([b.id])
    expect(await change(changed, true)).toEqual([b.id])
    expect(await change([b.id], true)).toEqual([])
    expect((await s.call('/api/assets')).body.items).toMatchObject([{ id: a.id }])
  })

  it('每条素材的来源行在 SQL 层限到三条：返回三条但来源数是真实总数', async () => {
    const s = await setup()
    const asset = await s.asset('来源很多')
    // 给同一条素材登记五条来源：来源都挂在真实画布上，不会被索引的清理删掉
    const put = s.server.db.$client.prepare(
      'INSERT INTO media_sources(owner_id,asset_id,source_type,source_id,locator,canvas_id,label,created_at,adopted) VALUES (?,?,?,?,?,?,?,?,0)',
    )
    for (let i = 0; i < 5; i++)
      put.run('local', asset.id, 'canvas', s.canvasId, `node-${i}`, s.canvasId, `来源${i}`, i)
    const page = await s.call('/api/assets?limit=10')
    expect(page.status).toBe(200)
    const item = page.body.items.find((entry: { id: string }) => entry.id === asset.id)
    expect(item).toBeTruthy()
    // 只返回三条来源行，但来源总数是真的五条
    expect(item.sources).toHaveLength(3)
    expect(item.sourceCount).toBe(5)
  })

  it('按来源替换和移除画布时都能用索引定位，不遍历所有者的全部来源', async () => {
    const s = await setup()
    const sql = s.server.db.$client
    const plan = (where: string, ...params: string[]) =>
      sql.prepare('EXPLAIN QUERY PLAN DELETE FROM media_sources WHERE ' + where).all(...params)
    expect(plan('source_type=? AND source_id=?', 'canvas', s.canvasId)).toContainEqual(
      expect.objectContaining({
        detail: expect.stringMatching(/SEARCH media_sources .*source_type=\? AND source_id=\?/),
      }),
    )
    expect(plan("canvas_id=? AND source_type IN ('canvas','job')", s.canvasId)).toContainEqual(
      expect.objectContaining({
        detail: expect.stringMatching(/SEARCH media_sources .*canvas_id=\?/),
      }),
    )
  })

  it('同一内容归多个所有者时，重建和删除只影响对应画布的来源', async () => {
    const s = await setup()
    const asset = await s.asset('共用原件')
    const bytes = await s.server.assets.readOriginal('local', asset.id)
    const other = await s.server.assets.ingest('other', Readable.from([bytes]), {
      mime: asset.mime,
      name: '他人的副本',
    })
    expect(other.id).toBe(asset.id)
    const project = insertProject(s.server.db, 'other', '另一项目')
    const canvas = insertCanvas(s.server.db, 'other', project, '另一画布')
    for (const id of [s.canvasId, canvas]) {
      const room = s.server.rooms.get(id)
      const doc = id === s.canvasId ? s.doc : createDoc(room.doc, { schedule: () => {} })
      createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
      room.flush()
    }
    await s.index.rebuild()
    const ids = (owner: string) =>
      s.index.sources(owner, asset.id, { limit: 50 }).items.map((item) => item.canvasId)
    expect(ids('local')).toEqual([s.canvasId])
    expect(ids('other')).toEqual([canvas])
    expect(
      (await request(s.server, `/api/canvases/${s.canvasId}`, { method: 'DELETE' })).status,
    ).toBe(204)
    expect(ids('local')).toEqual([])
    expect(ids('other')).toEqual([canvas])
  })

  it('补建期间删除画布、添加来源，删除空项目后只解除该项目的资产库归属', async () => {
    const s = await setup()
    const a = await s.asset('同份素材')
    createElement(s.doc, { kind: 'image', assetId: a.id, x: 0, y: 0, w: 10, h: 10 })
    s.server.rooms.get(s.canvasId).flush()
    const other = await createCanvas(s.server)
    const rebuilding = s.index.rebuild()
    createElement(other.doc, { kind: 'image', assetId: a.id, x: 0, y: 0, w: 10, h: 10 })
    s.server.rooms.get(other.id).flush()
    s.server.library.create('local', {
      kind: 'prop',
      name: '盒子',
      images: [{ slot: 'main', assetId: a.id }],
      projectId: s.projectId,
      description: '',
      tags: {},
      voice: null,
      video: null,
      models: [],
      profile: null,
    })
    expect(
      (await request(s.server, `/api/canvases/${s.canvasId}`, { method: 'DELETE' })).status,
    ).toBe(204)
    await rebuilding
    const sources = () => s.index.sources('local', a.id, { limit: 50 }).items
    expect(sources()).toEqual([
      expect.objectContaining({ type: 'canvas', canvasId: other.id }),
      expect.objectContaining({ type: 'library', projectId: s.projectId }),
    ])
    expect(
      (await request(s.server, `/api/projects/${s.projectId}`, { method: 'DELETE' })).status,
    ).toBe(204)
    expect(sources()).toEqual([
      expect.objectContaining({ type: 'canvas', canvasId: other.id }),
      expect.objectContaining({ type: 'library', projectId: null }),
    ])
  })

  it('一页素材的来源数与来源行一起查，查询次数不随素材条数增长，静态查询不清理全库', async () => {
    const s = await setup()
    for (let i = 0; i < 12; i++) await s.asset(`批量${i}`)
    const sqls: string[] = []
    const prepare = s.server.db.$client.prepare.bind(s.server.db.$client)
    s.server.db.$client.prepare = ((sql: string) => {
      sqls.push(sql)
      return prepare(sql)
    }) as never
    const page = s.index.list('local', { q: '', limit: 50 })
    expect(page.items).toHaveLength(12)
    // 来源数与来源行各查一次，不能每条素材再查两次
    // 一页素材的来源数与来源行各查一次：都是按素材批量查的
    expect(sqls.filter((sql) => sql.includes('asset_id IN ('))).toHaveLength(2)
    expect(sqls.filter((sql) => sql.includes('count(*) n FROM media_sources'))).toHaveLength(1)
    expect(
      sqls.filter((sql) =>
        sql.includes('count(*) n FROM media_sources WHERE owner_id=? AND asset_id=?'),
      ),
    ).toHaveLength(0)
    // 来源行在 SQL 层就限到三条，不把整页的来源行都拉回来
    expect(sqls.some((sql) => sql.includes('ROW_NUMBER()'))).toBe(true)
    s.index.sources('local', page.items[0]!.id, { limit: 50 })
    expect(sqls.filter((sql) => /^\s*(DELETE FROM|UPDATE) media_sources/i.test(sql))).toEqual([])
  })
})

describe('素材检索接口的错误映射', () => {
  const stub = (fail: () => never) =>
    ({
      list: fail,
      sources: fail,
    }) as unknown as MediaIndex

  it('索引还没建好时说明正在建立，而不是返回空列表', async () => {
    const app = new Hono<AuthEnv>()
    app.use('*', async (c, next) => {
      c.set('principal', { id: 'local', role: 'owner' })
      await next()
    })
    app.route(
      '/',
      mediaLibraryRoutes(
        stub(() => {
          throw new MediaIndexError('media_index_building', '正在建立素材索引，请稍后重试')
        }),
      ),
    )
    const res = await app.request('/api/assets')
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ error: 'media_index_building' })
  })

  it('不存在的素材来源返回找不到', async () => {
    const app = new Hono<AuthEnv>()
    app.use('*', async (c, next) => {
      c.set('principal', { id: 'local', role: 'owner' })
      await next()
    })
    app.route(
      '/',
      mediaLibraryRoutes(
        stub(() => {
          throw new MediaIndexError('not_found', '素材不存在')
        }),
      ),
    )
    const res = await app.request('/api/assets/a1/sources')
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'not_found' })
  })
})
