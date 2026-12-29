import type { AgentItem } from '@plein/protocol'
import { and, desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import type { DB } from '../storage/db'
import { agentSessionItems, agentSessions, agentTurns } from '../storage/schema'
import { summaryFields, turnSummary } from './turn-store'

/** 会话表的一行 */
export type SessionRow = typeof agentSessions.$inferSelect

const listFields = {
  id: agentSessions.id,
  canvas_id: agentSessions.canvas_id,
  agent: agentSessions.agent,
  title: agentSessions.title,
  settings: agentSessions.settings,
  context: agentSessions.context,
  created_at: agentSessions.created_at,
  updated_at: agentSessions.updated_at,
}
export type SummaryRow = Pick<SessionRow, keyof typeof listFields>

/** 比较上一次成功提交的元数据，仅更新变化列。旧版整段 items 单独处理。 */
const metadata = ({
  id: _,
  owner_id: _owner,
  canvas_id: _canvas,
  agent: _agent,
  created_at: _created,
  items: _items,
  ...rest
}: SessionRow) => rest

/**
 * 会话读写的存储模块：业务层只拿结构化数据，不直接 import Drizzle。
 * 见 CONTRIBUTING.md「结构调整约定 › 数据访问」。
 */
export class SessionStore {
  private saved = new WeakMap<SessionRow, ReturnType<typeof metadata>>()
  constructor(private db: DB) {}

  /** 一次读回会话摘要。沿 agent_turns_session 找末轮，避免将全部转录和工具输出加载进 JS。 */
  list(canvasId: string, ownerId: string) {
    const latest = alias(agentTurns, 'latest')
    const last = this.db
      .select({ id: latest.id })
      .from(latest)
      .where(eq(latest.session_id, agentSessions.id))
      .orderBy(desc(latest.created_at), desc(latest.id))
      .limit(1)
    return this.db
      .select({ row: listFields, turn: summaryFields })
      .from(agentSessions)
      .leftJoin(agentTurns, eq(agentTurns.id, last))
      .where(and(eq(agentSessions.canvas_id, canvasId), eq(agentSessions.owner_id, ownerId)))
      .orderBy(desc(agentSessions.updated_at))
      .limit(50)
      .all()
      .map(({ row, turn }) => ({ row, lastTurn: turn ? turnSummary(turn) : undefined }))
  }

  find(id: string): SessionRow | undefined {
    const row = this.db.select().from(agentSessions).where(eq(agentSessions.id, id)).get()
    if (row) this.saved.set(row, metadata(row))
    return row
  }

  items(row: SessionRow): AgentItem[] {
    if (row.items !== '[]') {
      try {
        const items = JSON.parse(row.items)
        return Array.isArray(items) ? items : []
      } catch {
        return []
      }
    }
    return this.db
      .select({ item: agentSessionItems.item })
      .from(agentSessionItems)
      .where(eq(agentSessionItems.session_id, row.id))
      .orderBy(agentSessionItems.seq)
      .all()
      .map((r) => r.item)
  }

  insert(row: SessionRow): void {
    this.db.insert(agentSessions).values(row).run()
  }

  /** 按 ID 更新或移除指定条目。首次写旧会话时，条目转存与清空旧列同事务提交。 */
  save(row: SessionRow, dirty: ReadonlyMap<string, AgentItem | null>): void {
    const previous = this.saved.get(row)
    const next = metadata(row)
    const changed = Object.fromEntries(
      Object.entries(next).filter(([key, value]) => previous?.[key as keyof typeof next] !== value),
    )
    if (row.items !== '[]') changed.items = '[]'
    const update = Object.keys(changed).length > 0
    if (!update && !dirty.size) return
    this.db.transaction((tx) => {
      // 仅首次写旧会话时在 SQLite 内批量转存，避免逐条在 JS 中重编码整段历史。
      // 按数组下标插入，后续更新同一 item_id 不会打乱顺序。
      if (row.items !== '[]')
        tx.run(sql`
          insert into ${agentSessionItems} (session_id, item_id, item)
          select s.id, json_extract(i.value, '$.id'), i.value
          from ${agentSessions} as s, json_each(case when json_valid(s.items) then s.items else '[]' end) as i
          where s.id = ${row.id} and i.type = 'object' and json_type(i.value, '$.id') = 'text'
          order by i.key
          on conflict(session_id, item_id) do update set item = excluded.item
        `)
      if (update) tx.update(agentSessions).set(changed).where(eq(agentSessions.id, row.id)).run()
      for (const [id, item] of dirty) {
        if (!item) {
          tx.delete(agentSessionItems)
            .where(and(eq(agentSessionItems.session_id, row.id), eq(agentSessionItems.item_id, id)))
            .run()
          continue
        }
        tx.insert(agentSessionItems)
          .values({ session_id: row.id, item_id: id, item })
          .onConflictDoUpdate({
            target: [agentSessionItems.session_id, agentSessionItems.item_id],
            set: { item: sql`excluded.item` },
          })
          .run()
      }
    })
    this.saved.set(row, next)
    row.items = '[]'
  }

  remove(id: string): void {
    this.db.delete(agentSessions).where(eq(agentSessions.id, id)).run()
  }
}
