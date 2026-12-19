import type { ProjectDirectory } from '@plein/protocol'
import type { DesktopProjectDirectory } from '@plein/protocol/local-server'
import { containsPath, writeProjectDirectory } from './directory-files'
import { DirectoryStore, type DirectoryBinding } from './directory-store'
import type { PackageDeps } from './package-types'

const failure = (e: unknown) => (e instanceof Error ? e.message : '请检查项目目录是否可写。')

/** 本机目录是整个项目的单向副本。共享素材库和 Yjs 主库始终可离线编辑。 */
export class ProjectDirectories {
  private store: DirectoryStore
  private timer?: NodeJS.Timeout
  private errors = new Map<string, string>()
  private running = new Map<string, Promise<void>>()
  private changed?: (dirs: DesktopProjectDirectory[]) => void
  private lastRoutes = ''
  private closing = false

  constructor(private deps: PackageDeps) {
    this.store = new DirectoryStore(deps.db)
    for (const row of this.store.list()) this.watch(row.project_id)
  }

  has(owner: string, id: string) {
    return !!this.store.project(owner, id)
  }

  status(id: string): ProjectDirectory {
    const row = this.store.get(id)
    return {
      path: row?.path ?? null,
      syncedAt: row?.synced_at ?? null,
      syncing: this.running.has(id),
      error: this.errors.get(id) ?? null,
    }
  }

  onChange(fn: (dirs: DesktopProjectDirectory[]) => void) {
    this.changed = fn
    this.notify()
  }

  private notify() {
    if (!this.changed) return
    const routes = this.store
      .list()
      .filter((r) => !this.errors.has(r.project_id))
      .map((row) => ({
        projectId: row.project_id,
        path: row.path,
        canvasIds: this.store.canvasIds(row.project_id),
      }))
    const key = JSON.stringify(routes)
    if (key === this.lastRoutes) return
    this.lastRoutes = key
    this.changed(routes)
  }

  private watch(id: string) {
    this.store.watch(id)
    this.timer ??= setInterval(() => {
      if (!this.running.size && !this.deps.assets.activity.busy) void this.drain()
    }, 4000).unref()
  }

  private async drain() {
    this.notify()
    for (const row of this.store.dirty()) {
      if (this.running.size) break
      // 同步错误显示在项目目录面板。等待用户重试或下一次编辑，避免离线时不断写盘。
      await this.save(row.owner_id, row.project_id, row.path, row).catch(() => {})
    }
    if (!this.running.size && !this.store.list().length) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private available() {
    if (this.running.size || this.closing) throw new Error('正在同步项目目录，请稍后重试。')
  }

  async set(owner: string, id: string, path: string) {
    this.available()
    for (const row of this.store.list()) {
      if (row.path === path && row.project_id === id) return this.sync(owner, id)
      if (containsPath(row.path, path) || containsPath(path, row.path))
        throw new Error('请选择独立的项目目录，避免与已有目录重叠。')
    }
    this.watch(id)
    await this.save(owner, id, path)
    return this.status(id)
  }

  async sync(owner: string, id: string) {
    this.available()
    const binding = this.store.get(id)
    if (!binding) throw new Error('请先选择项目目录。')
    await this.save(owner, id, binding.path, binding)
    return this.status(id)
  }

  remove(id: string) {
    this.available()
    this.store.unbind(id)
    this.errors.delete(id)
    this.notify()
    return this.status(id)
  }

  private async save(owner: string, id: string, path: string, binding?: DirectoryBinding) {
    const job = this.deps.assets.activity.run(async () => {
      // 先清标记，复制过程中发生的编辑会重新置脏，不能被本轮完成时覆盖。
      if (binding || !this.store.get(id)) this.store.startSync(id)
      try {
        const saved = await writeProjectDirectory(this.deps, owner, id, path, binding)
        if (!this.has(owner, id)) throw new Error('项目已删除')
        this.store.bind(saved)
        this.errors.delete(id)
      } catch (error) {
        if (binding) this.errors.set(id, failure(error))
        else if (!this.store.get(id)) this.store.stopWatching(id)
        throw error
      }
    })
    this.running.set(id, job)
    try {
      await job
    } finally {
      this.running.delete(id)
      this.notify()
    }
  }

  async close() {
    this.closing = true
    clearInterval(this.timer)
    await Promise.allSettled(this.running.values())
    if (!this.store.list().length) return
    for (const id of this.deps.rooms.loaded()) this.deps.rooms.get(id).persistNow()
    await this.drain()
  }
}
