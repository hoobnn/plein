import { previewWriter } from '../storage/previews'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as syncProtocol from 'y-protocols/sync'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as Y from 'yjs'
import { createDoc, type PleinDoc } from '@plein/doc'
import { asc, eq, sql } from 'drizzle-orm'
import type { DB } from '../storage/db'
import { canvases, docUpdates } from '../storage/schema'
import { applyUpdates } from './snapshot'

const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1
/** 增量更新条数超过它就合并成一条 */
const COMPACT_AFTER = 500
/** 没有连接、也没有服务端租约后多久卸载文档 */
const UNLOAD_DELAY_MS = 30_000
/** 增量先攒一会儿再合并成一条写库：拖动、输入时每秒几十条更新只落几次盘 */
const WRITE_DELAY_MS = 50
/** 攒的增量超过这么大立即写，免得粘贴大段内容时内存里压太多 */
const WRITE_MAX_BYTES = 1 << 20

/** 一个 WebSocket 连接；与具体的 WS 库解耦，便于测试 */
export interface Conn {
  send(data: Uint8Array): void
  close(code?: number, reason?: string): void
  readOnly: boolean
}

interface ConnState {
  /** 这个连接控制的 awareness clientID，断开时清掉 */
  clients: Set<number>
}

/**
 * 一个画布的协作房间：内存中的 Y.Doc + 连接 + awareness，增量写入 SQLite。
 * 协议与 y-websocket 客户端兼容（sync / awareness 两类消息）。
 *
 * 数据访问例外：本文件直连 Drizzle 是有意为之，属于 CONTRIBUTING「数据访问」里的基础设施直连。
 * 房间状态是协作同步的一部分，不是某个 HTTP 传输层的业务数据：
 * 增量写入要用预编译语句走热路径，写增量与更新画布时间戳必须同事务，
 * 拆到通用存储模块反而要把预编译语句和事务边界拆散。
 */
export class Room {
  readonly doc = new Y.Doc({ gc: true })
  readonly awareness = new awarenessProtocol.Awareness(this.doc)
  private conns = new Map<Conn, ConnState>()
  /** 服务端代码（任务、整组运行）持有的租约数；有租约时不卸载 */
  private leases = 0
  /** 已写库、尚未合并的增量条数 */
  private pending = 0
  /** 载入时库里就只有一条快照，之后没再写过：没有可合并的 */
  private compacted: boolean
  /** 还没写库的增量 */
  private buffer: Uint8Array[] = []
  private bufferBytes = 0
  private flushing = false
  private writeTimer: NodeJS.Timeout | null = null
  private unloadTimer: NodeJS.Timeout | null = null

  constructor(
    readonly id: string,
    private store: DocStore,
    private onEmpty: (room: Room) => void,
  ) {
    const updates = store.load(id)
    applyUpdates(this.doc, updates, this)
    this.compacted = updates.length <= 1
    this.awareness.setLocalState(null)

    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== this) this.persist(update)
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MESSAGE_SYNC)
      syncProtocol.writeUpdate(enc, update)
      // 发起方已经有这条更新，不用回传
      this.broadcast(encoding.toUint8Array(enc), origin)
    })

    this.awareness.on(
      'update',
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        const changed = [...added, ...updated, ...removed]
        const state = this.conns.get(origin as Conn)
        if (state) {
          for (const c of added) state.clients.add(c)
          for (const c of removed) state.clients.delete(c)
        }
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, MESSAGE_AWARENESS)
        encoding.writeVarUint8Array(
          enc,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed),
        )
        this.broadcast(encoding.toUint8Array(enc))
      },
    )
  }

  get size() {
    return this.conns.size
  }

  /** 既没有连接也没有租约：可以卸载 */
  get idle() {
    return this.conns.size === 0 && this.leases === 0
  }

  join(conn: Conn) {
    this.cancelUnload()
    this.conns.set(conn, { clients: new Set() })
    // 先发 step1，客户端回 step2 补齐服务端缺的部分
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MESSAGE_SYNC)
    syncProtocol.writeSyncStep1(enc, this.doc)
    conn.send(encoding.toUint8Array(enc))
    const states = this.awareness.getStates()
    if (states.size > 0) {
      const a = encoding.createEncoder()
      encoding.writeVarUint(a, MESSAGE_AWARENESS)
      encoding.writeVarUint8Array(
        a,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]),
      )
      conn.send(encoding.toUint8Array(a))
    }
  }

  receive(conn: Conn, data: Uint8Array) {
    const decoder = decoding.createDecoder(data)
    const enc = encoding.createEncoder()
    const type = decoding.readVarUint(decoder)
    if (type === MESSAGE_SYNC) {
      encoding.writeVarUint(enc, MESSAGE_SYNC)
      if (conn.readOnly) {
        // 只读连接只处理 step1（拉取），忽略任何写入
        if (decoding.readVarUint(decoder) === syncProtocol.messageYjsSyncStep1) {
          syncProtocol.readSyncStep1(decoder, enc, this.doc)
        }
      } else {
        syncProtocol.readSyncMessage(decoder, enc, this.doc, conn)
      }
      if (encoding.length(enc) > 1) conn.send(encoding.toUint8Array(enc))
    } else if (type === MESSAGE_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(
        this.awareness,
        decoding.readVarUint8Array(decoder),
        conn,
      )
    }
  }

  leave(conn: Conn) {
    const state = this.conns.get(conn)
    if (!state) return
    this.conns.delete(conn)
    awarenessProtocol.removeAwarenessStates(this.awareness, [...state.clients], null)
    this.scheduleUnload()
  }

  retain() {
    this.leases++
    this.cancelUnload()
  }

  release() {
    this.leases = Math.max(0, this.leases - 1)
    this.scheduleUnload()
  }

  /** 空闲时安排卸载；连接或租约回来会取消 */
  scheduleUnload(delay = UNLOAD_DELAY_MS) {
    if (!this.idle || this.unloadTimer) return
    this.unloadTimer = setTimeout(() => {
      this.unloadTimer = null
      try {
        this.onEmpty(this)
      } catch (error) {
        console.error('[sync] 房间快照尚未写入，将重试卸载', error)
        this.scheduleUnload(1000)
      }
    }, delay)
    this.unloadTimer.unref?.()
  }

  private cancelUnload() {
    if (this.unloadTimer) {
      clearTimeout(this.unloadTimer)
      this.unloadTimer = null
    }
  }

  /** 增量进缓冲区，定时合并写库 */
  private persist(update: Uint8Array) {
    this.buffer.push(update)
    this.bufferBytes += update.byteLength
    if (this.bufferBytes >= WRITE_MAX_BYTES) this.flush()
    else this.scheduleWrite()
  }

  private scheduleWrite(delay = WRITE_DELAY_MS) {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      try {
        this.flush()
      } catch (err) {
        console.error('[sync] 文档尚未写入，将重试', err)
      }
    }, delay)
    this.writeTimer.unref?.()
  }

  /**
   * 缓冲的增量是否已经写进 SQLite。
   * 收到（内存里的文档）和保存下来是两回事：只有这里返回 true 才能对外说「已保存」。
   */
  persistNow() {
    try {
      this.flush()
    } catch {
      return false
    }
    return this.buffer.length === 0 && !this.flushing
  }

  /** 把缓冲的增量合并成一条写库；攒够条数再整体合并成快照 */
  flush() {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = null
    }
    if (this.flushing || this.buffer.length === 0) return
    this.flushing = true
    const count = this.buffer.length
    const size = this.bufferBytes
    const merged = this.buffer.length === 1 ? this.buffer[0]! : Y.mergeUpdates(this.buffer)
    try {
      this.store.append(this.id, merged, this.doc)
      this.compacted = false
      this.buffer.splice(0, count)
      this.bufferBytes -= size
      if (++this.pending >= COMPACT_AFTER) this.compact()
    } catch (err) {
      this.scheduleWrite(1000)
      throw err
    } finally {
      this.flushing = false
      if (this.buffer.length) this.scheduleWrite()
    }
  }

  /**
   * 把所有增量合并成一条快照。缓冲里没写库的增量直接丢弃是安全的：快照编码的是整个文档，已经包含它们。
   * 进程被强杀时最多丢最近 WRITE_DELAY_MS 内的更新；客户端重连时会把它们重新同步上来。
   */
  compact() {
    if (this.writeTimer) clearTimeout(this.writeTimer)
    this.writeTimer = null
    this.store.replace(this.id, Y.encodeStateAsUpdate(this.doc), this.buffer.length > 0, this.doc)
    this.buffer = []
    this.bufferBytes = 0
    this.pending = 0
    this.compacted = true
  }

  /** 卸载前收尾：有增量才合并成快照。只是打开看过的画布不把整份文档重写一遍 */
  settle() {
    if (this.compacted && this.buffer.length === 0) this.store.unchanged?.(this.id)
    else this.compact()
  }

  /** 关闭所有连接并释放（画布被删除或服务关闭） */
  close(code = 1001, reason = 'closing') {
    if (this.writeTimer) clearTimeout(this.writeTimer)
    this.writeTimer = null
    for (const conn of this.conns.keys()) {
      try {
        conn.close(code, reason)
      } catch {
        // 已断开的连接不能阻止其他房间保存，以及当前房间释放文档和定时器。
      }
    }
    this.conns.clear()
    if (this.unloadTimer) clearTimeout(this.unloadTimer)
    this.awareness.destroy()
    this.doc.destroy()
  }

  private broadcast(data: Uint8Array, except?: unknown) {
    for (const conn of this.conns.keys()) {
      if (conn === except) continue
      try {
        conn.send(data)
      } catch {
        // A broken browser connection must not abort the document mutation or its other recipients.
        this.leave(conn)
        try {
          conn.close(1011, 'send failed')
        } catch {
          /* Already disconnected. */
        }
      }
    }
  }
}

/** Yjs 更新的持久化 */
export interface DocStore {
  load(canvasId: string): Uint8Array[]
  append(canvasId: string, update: Uint8Array, doc?: Y.Doc): void
  replace(canvasId: string, state: Uint8Array, hasNewEdits?: boolean, doc?: Y.Doc): void
  /** 卸载时内容与库里一致、不需要写入 */
  unchanged?(canvasId: string): void
}

export function sqliteDocStore(db: DB, onPersist?: (canvasId: string) => void): DocStore {
  const preview = previewWriter(db)
  // 每次编辑都会走 append：预编译语句，不在热路径上重复生成 SQL
  const select = db
    .select({ data: docUpdates.data })
    .from(docUpdates)
    .where(eq(docUpdates.canvas_id, sql.placeholder('id')))
    .orderBy(asc(docUpdates.id))
    .prepare()
  const insert = db
    .insert(docUpdates)
    .values({
      canvas_id: sql.placeholder('id'),
      data: sql.placeholder('data'),
      created_at: sql.placeholder('at'),
    })
    .prepare()
  const touch = db
    .update(canvases)
    .set({ updated_at: sql`${sql.placeholder('at')}` })
    .where(eq(canvases.id, sql.placeholder('id')))
    .prepare()
  return {
    load: (id) => select.all({ id }).map((r) => new Uint8Array(r.data)),
    append(id, update, doc) {
      const at = Date.now()
      db.transaction(() => {
        const saved = insert.run({ id, data: Buffer.from(update), at })
        if (doc) preview(id, saved.lastInsertRowid, doc)
        touch.run({ id, at })
        onPersist?.(id)
      })
    },
    replace: (id, state, hasNewEdits, doc) =>
      db.transaction((tx) => {
        tx.delete(docUpdates).where(eq(docUpdates.canvas_id, id)).run()
        const at = Date.now()
        const saved = insert.run({ id, data: Buffer.from(state), at })
        if (doc) preview(id, saved.lastInsertRowid, doc)
        // 关闭或卸载时，快照可能包含尚未走过 append 的更新。单纯压缩不算编辑。
        if (hasNewEdits) touch.run({ id, at })
        onPersist?.(id)
      }),
    unchanged: (id) => onPersist?.(id),
  }
}

/** 一段时间内持有房间，期间不会被卸载；用完必须 release */
export interface RoomLease {
  room: Room
  release(): void
}

/**
 * 房间管理：按需加载，空闲（无连接、无租约）一段时间后合并并卸载。
 * 短暂读写用 get；跨 await 长时间持有文档（任务执行、整组运行）必须用 acquire，
 * 否则房间可能在中途被卸载，之后的写入不会持久化。
 */
export class Rooms {
  private rooms = new Map<string, Room>()
  /** 已删除的画布：不再重建房间，免得残留任务把写入落到不存在的画布上 */
  private dropped = new Set<string>()
  private dropListeners = new Set<(id: string) => void>()
  private loadListeners = new Set<(id: string) => void>()

  constructor(private store: DocStore) {}

  get(id: string): Room {
    if (this.dropped.has(id)) throw new Error(`画布 ${id} 已删除`)
    let room = this.rooms.get(id)
    if (!room) {
      room = new Room(id, this.store, (r) => this.unload(r.id))
      this.rooms.set(id, room)
      // 只被服务端代码短暂打开的房间也要能卸载
      room.scheduleUnload()
      for (const fn of this.loadListeners) fn(id)
    }
    return room
  }

  acquire(id: string): RoomLease {
    const room = this.get(id)
    room.retain()
    let released = false
    return {
      room,
      release: () => {
        if (released) return
        released = true
        room.release()
      },
    }
  }

  /**
   * 短暂读写一次文档：打开、执行、销毁，fn 必须是同步的。
   * 画布已删除时，给了 fallback 就返回它，否则抛错。origin 是写入的事务 origin（默认 LOCAL_ORIGIN）。
   */
  withDoc<T>(id: string, fn: (doc: PleinDoc) => T, fallback?: T, origin?: unknown): T {
    let doc: PleinDoc
    try {
      doc = createDoc(this.get(id).doc, origin === undefined ? undefined : { origin })
    } catch (err) {
      if (fallback !== undefined) return fallback
      throw err
    }
    try {
      return fn(doc)
    } finally {
      doc.destroy()
    }
  }

  /** 只读历史查询复用在线文档；离线画布只在临时副本上解析，不触发加载迁移或落盘。 */
  withDocView<T>(id: string, fn: (doc: PleinDoc) => T, fallback: T): T {
    if (this.dropped.has(id)) return fallback
    if (this.rooms.has(id)) return this.withDoc(id, fn, fallback)
    const snapshot = new Y.Doc()
    let doc: PleinDoc | undefined
    try {
      try {
        applyUpdates(snapshot, this.store.load(id))
        doc = createDoc(snapshot, { schedule: () => {} })
      } catch {
        return fallback
      }
      return fn(doc)
    } finally {
      doc?.destroy()
      snapshot.destroy()
    }
  }

  /** 当前在内存里的画布 id */
  loaded(): string[] {
    return [...this.rooms.keys()]
  }

  has(id: string) {
    return this.rooms.has(id)
  }

  /** 本次运行中删除过的画布 id：不能再拿来建画布（项目包导入时视为冲突） */
  wasDropped(id: string) {
    return this.dropped.has(id)
  }

  /** 画布被删除时通知（停止它的任务和智能体会话） */
  /** 画布从库里载入内存后（还没有连接收到它之前）调用，用来迁移旧数据 */
  onLoad(fn: (id: string) => void): () => void {
    this.loadListeners.add(fn)
    return () => this.loadListeners.delete(fn)
  }

  onDrop(fn: (id: string) => void): () => void {
    this.dropListeners.add(fn)
    return () => this.dropListeners.delete(fn)
  }

  /** 画布被删除：通知订阅者、断开连接，不再写入 */
  drop(id: string) {
    this.dropped.add(id)
    for (const fn of this.dropListeners) fn(id)
    const room = this.rooms.get(id)
    if (!room) return
    this.rooms.delete(id)
    room.close(4404, 'canvas deleted')
  }

  unload(id: string) {
    const room = this.rooms.get(id)
    if (!room?.idle) return
    room.settle()
    this.rooms.delete(id)
    room.close()
  }

  /** 服务关闭前合并所有房间 */
  closeAll() {
    for (const room of this.rooms.values()) {
      room.settle()
      room.close()
    }
    this.rooms.clear()
  }
}
