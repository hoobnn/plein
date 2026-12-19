import type { DB } from '../storage/db'
import { getProject } from '../storage/canvases'

export interface DirectoryBinding {
  project_id: string
  path: string
  marker: string
  synced_at: number
}

/**
 * 跟本机连接同寿命的脏标记。数据库事务回滚时标记也回滚，无需在 UI、MCP、导入、
 * 检查点与 Yjs 的每个写入入口各加一次通知。未设置项目目录时不安装触发器。
 */
export class DirectoryStore {
  private watching = false
  constructor(private db: DB) {}

  project(owner: string, id: string) {
    return getProject(this.db, owner, id)
  }

  get(id: string) {
    return this.db.$client
      .prepare('SELECT * FROM project_directories WHERE project_id = ?')
      .get(id) as DirectoryBinding | undefined
  }

  list() {
    return this.db.$client
      .prepare(`SELECT d.*, p.owner_id FROM project_directories d
      JOIN projects p ON d.project_id = p.id`)
      .all() as (DirectoryBinding & { owner_id: string })[]
  }

  canvasIds(id: string) {
    return this.db.$client
      .prepare('SELECT id FROM canvases WHERE project_id = ? ORDER BY id')
      .pluck()
      .all(id) as string[]
  }

  bind(binding: DirectoryBinding) {
    this.db.$client
      .prepare(`INSERT INTO project_directories(project_id,path,marker,synced_at)
      VALUES (@project_id,@path,@marker,@synced_at) ON CONFLICT(project_id)
      DO UPDATE SET path=excluded.path,marker=excluded.marker,synced_at=excluded.synced_at`)
      .run(binding)
  }

  unbind(id: string) {
    this.db.$client.prepare('DELETE FROM project_directories WHERE project_id = ?').run(id)
    this.stopWatching(id)
  }

  stopWatching(id: string) {
    if (this.watching) this.db.$client.prepare('DELETE FROM directory_watch WHERE id = ?').run(id)
  }

  watch(id: string) {
    const db = this.db.$client
    if (!this.watching) {
      db.exec('CREATE TEMP TABLE directory_watch(id TEXT PRIMARY KEY, dirty INTEGER NOT NULL)')
      for (const table of [
        'projects',
        'canvases',
        'canvas_checkpoints',
        'doc_updates',
        'jobs',
        'library_items',
      ]) {
        for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
          const rows =
            action === 'UPDATE' ? ['OLD', 'NEW'] : action === 'DELETE' ? ['OLD'] : ['NEW']
          const conditions = rows.map((row) => {
            if (table === 'projects') return `id = ${row}.id`
            // 资产库条目可以被其他项目引用。
            if (table === 'library_items') return '1'
            if (table === 'doc_updates' || table === 'jobs')
              return `id = (SELECT project_id FROM canvases WHERE id = ${row}.canvas_id)`
            return `id = ${row}.project_id`
          })
          db.exec(`CREATE TEMP TRIGGER directory_${table}_${action} AFTER ${action} ON main.${table}
            BEGIN UPDATE directory_watch SET dirty = 1 WHERE dirty = 0 AND (${conditions.join(' OR ')}); END`)
        }
      }
      this.watching = true
    }
    db.prepare('INSERT OR IGNORE INTO directory_watch(id,dirty) VALUES (?,1)').run(id)
  }

  startSync(id: string) {
    this.db.$client.prepare('UPDATE directory_watch SET dirty = 0 WHERE id = ?').run(id)
  }

  dirty() {
    if (!this.watching) return []
    return this.db.$client
      .prepare(`SELECT d.*, p.owner_id FROM directory_watch w
      JOIN project_directories d ON w.id = d.project_id JOIN projects p ON w.id = p.id
      WHERE w.dirty = 1`)
      .all() as (DirectoryBinding & { owner_id: string })[]
  }
}
