import Database from 'better-sqlite3'
import type { AgentItem } from '@plein/protocol'
import { describe, expect, it } from 'vite-plus/test'
import { wrapDb, type DB } from '../storage/db'
import { migrate } from '../storage/migrate'
import { MIGRATIONS } from '../storage/migrations.gen'
import { agentSessionItems, agentSessions, agentTurns, canvases } from '../storage/schema'
import { SessionStore } from './session-store'
import { TurnStore } from './turn-store'

function setup() {
  const queries: string[] = []
  const raw = new Database(':memory:', { verbose: (sql) => queries.push(String(sql)) })
  const db = wrapDb(raw)
  db.insert(canvases)
    .values({ id: 'c', owner_id: 'local', title: 'c', created_at: 1, updated_at: 1 })
    .run()
  return { queries, db, store: new SessionStore(db) }
}

function seed(db: DB, id: string, order: number, items: AgentItem[] = []) {
  db.insert(agentSessions)
    .values({
      id,
      owner_id: 'local',
      canvas_id: 'c',
      agent: 'builtin',
      title: id,
      items: JSON.stringify(items),
      created_at: order,
      updated_at: order,
    })
    .run()
}

const text = (id: string, value = id): AgentItem => ({ type: 'text', id, text: value, at: 1 })

describe('会话存储', () => {
  it('旧库升级后仍能读写，首次写入原子转存，更新与取消不改变条目次序', () => {
    const sqlite = new Database(':memory:')
    try {
      const migration = MIGRATIONS.findIndex((m) => m.tag.startsWith('0018_'))
      expect(migration).toBeGreaterThan(0)
      migrate(sqlite, MIGRATIONS.slice(0, migration))
      sqlite
        .prepare(
          'INSERT INTO canvases (id,owner_id,title,created_at,updated_at) VALUES (?,?,?,?,?)',
        )
        .run('c', 'local', 'c', 1, 1)
      const old = [text('z', '旧消息🙂'), text('a')]
      sqlite
        .prepare(
          'INSERT INTO agent_sessions (id,owner_id,canvas_id,agent,title,items,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run('s', 'local', 'c', 'builtin', 's', JSON.stringify(old), 1, 1)
      const db = wrapDb(sqlite)
      const store = new SessionStore(db)
      const row = store.find('s')!
      expect(store.items(row)).toEqual(old)
      row.settings = '{"compactAt":0.8}'
      const dirty = new Map<string, AgentItem | null>([
        ['z', text('z', '改写')],
        ['x', text('x')],
      ])
      sqlite.exec(
        "create trigger fail_new before insert on agent_session_items when NEW.item_id = 'x' begin select raise(abort, 'failed'); end;",
      )
      expect(() => store.save(row, dirty)).toThrow()
      expect(store.items(store.find('s')!)).toEqual(old)
      expect(db.select().from(agentSessionItems).all()).toHaveLength(0)
      sqlite.exec('drop trigger fail_new')
      store.save(row, dirty)
      expect(store.find('s')!.items).toBe('[]')
      expect(store.items(row)).toEqual([text('z', '改写'), text('a'), text('x')])
      store.save(
        row,
        new Map([
          ['x', null],
          ['b', text('b')],
        ]),
      )
      const reopened = new SessionStore(db)
      const after = reopened.find('s')!
      expect(after.settings).toBe(row.settings)
      expect(reopened.items(after)).toEqual([text('z', '改写'), text('a'), text('b')])
      reopened.remove('s')
      expect(db.select().from(agentSessionItems).all()).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  it('历史从空增至 512 KiB 后，新增和更新的写入量不变，配置只写变化列', () => {
    const { db, store, queries } = setup()
    try {
      const run = (size: number) => {
        seed(db, 's', 1, size ? [text('old', 'x'.repeat(size))] : [])
        const row = store.find('s')!
        row.title = '转存'
        store.save(row, new Map())
        queries.length = 0
        row.context = '{"messages":1}'
        store.save(row, new Map())
        store.save(row, new Map([['m', text('m', '第一段')]]))
        store.save(row, new Map([['m', text('m', '第一段和第二段')]]))
        const writes = queries.filter((q) => /^(update|insert)/i.test(q))
        expect(writes).toHaveLength(3)
        expect(writes[0]).toMatch(/set "context" = /i)
        expect(writes[0]).not.toMatch(/"items"|"settings"/)
        const after = store.items(store.find('s')!)
        expect(after.at(-1)).toEqual(text('m', '第一段和第二段'))
        expect(after).toHaveLength(size ? 2 : 1)
        store.remove('s')
        return writes.map((q) => Buffer.byteLength(q))
      }
      expect(run(512 * 1024)).toEqual(run(0))
    } finally {
      db.$client.close()
    }
  })

  it('50 条摘要只读一次，不取展示正文和转录，末轮与详情顺序一致', () => {
    const { db, store, queries } = setup()
    try {
      const turns = new TurnStore(db)
      const large = 'x'.repeat(64 * 1024)
      for (let i = 0; i < 50; i++) {
        const id = 's' + i
        seed(db, id, i, [text('old', large)])
        if (!i) continue
        for (const suffix of ['a', 'b'])
          db.insert(agentTurns)
            .values({
              id: id + suffix,
              session_id: id,
              state: 'completed',
              created_at: i,
              transcript: JSON.stringify([{ role: 'user', content: large }]),
              execution: JSON.stringify({
                runs: [{ runId: id, nodeId: 'n' }],
                groups: [id],
                calls: [large],
              }),
            })
            .run()
      }
      queries.length = 0
      const rows = store.list('c', 'local')
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/"items"|"transcript"|\*/)
      expect(rows).toHaveLength(50)
      expect(rows[0]?.row.id).toBe('s49')
      expect(rows[0]?.lastTurn).toEqual(turns.last('s49'))
      expect(rows[0]?.lastTurn).toMatchObject({
        id: 's49b',
        runs: [{ runId: 's49', nodeId: 'n' }],
        groups: ['s49'],
      })
      expect(rows.at(-1)?.lastTurn).toBeUndefined()
      expect(store.list('c', 'other')).toHaveLength(0)
    } finally {
      db.$client.close()
    }
  })
})
