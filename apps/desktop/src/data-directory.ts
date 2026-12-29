import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { DesktopDataDirectory } from '@plein/protocol'
import {
  DATA_DIRECTORY_MARKER as marker,
  PROJECT_DIRECTORY_FOLDER,
} from '@plein/protocol/local-server'

interface Location {
  path: string
  id: string
}
interface Locations {
  active: Location | null
  pending: Location | null
}
const empty = (): Locations => ({ active: null, pending: null })
const stagePath = (loc: Location) => join(dirname(loc.path), '.plein-migrate-' + loc.id)
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'
const within = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** 与 writeProjectDirectory 使用同一边界。离线或上次同步失败的绑定也要检查。 */
function checkProjectDirectories(database: string, destination: string, immutable: boolean) {
  // SQLite 即便只读也会为 WAL 库创建辅助文件。只有离线且不依赖 WAL 的库可用 immutable。
  const file = immutable ? pathToFileURL(database).href + '?immutable=1' : database
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    // 老版本数据库可能还未创建项目目录表。
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_directories'")
        .get()
    )
      return
    for (const { path } of db.prepare('SELECT path FROM project_directories').iterate()) {
      if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('已绑定的项目目录路径无效')
      if (within(destination, path) || within(join(path, PROJECT_DIRECTORY_FOLDER), destination))
        throw new Error(`数据目录不能与已绑定的项目目录重叠：${path}`)
    }
  } finally {
    db.close()
  }
}

async function checkMigrationProjects(source: string, destination: string, offline: boolean) {
  const maintenance = join(source, 'maintenance')
  if (await exists(join(maintenance, 'restore-in-progress.json')))
    throw new Error('请先取消迁移，在原目录完成未结束的数据恢复。')
  const database = join(source, 'plein.db')
  checkProjectDirectories(database, destination, offline && !(await exists(database + '-wal')))
  // 同一重启还可执行已登记的恢复。该副本的绑定可能与当前数据库不同。
  const request = join(maintenance, 'pending-restore.json')
  if (!(await exists(request))) return
  const pending = JSON.parse(await readFile(request, 'utf8'))
  if (
    pending?.version !== 1 ||
    typeof pending.stage !== 'string' ||
    !/^(?:restored|restore-staging)\/[0-9a-f-]{36}$/.test(pending.stage)
  )
    throw new Error('无法核对待恢复数据的项目目录。请先完成或取消恢复。')
  checkProjectDirectories(join(maintenance, pending.stage, 'plein.db'), destination, true)
}

function validLocation(loc: unknown): loc is Location | null {
  if (loc === null) return true
  if (!loc || typeof loc !== 'object' || !('path' in loc) || !('id' in loc)) return false
  return (
    typeof loc.path === 'string' &&
    isAbsolute(loc.path) &&
    typeof loc.id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(loc.id)
  )
}

async function exists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

async function identified(path: string, id: string) {
  try {
    const file = join(path, marker)
    return (
      (await lstat(path)).isDirectory() &&
      (await lstat(file)).isFile() &&
      (await readFile(file, 'utf8')) === id
    )
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function copyTree(source: string, destination: string, rel = '') {
  const from = join(source, rel)
  const to = join(destination, rel)
  const info = await lstat(from)
  if (info.isSymbolicLink()) {
    const target = await realpath(from)
    if (!within(source, target))
      throw new Error(`请将指向数据目录外的链接替换为本地文件后重试：${rel}`)
    const link = relative(dirname(from), target) || '.'
    await symlink(link, to, (await stat(target)).isDirectory() ? 'dir' : 'file')
    return
  }
  if (info.isDirectory()) {
    await mkdir(to, { mode: 0o700 })
    for (const name of await readdir(from)) {
      if (!rel && name === marker) continue
      await copyTree(source, destination, join(rel, name))
    }
  } else if (info.isFile()) {
    await copyFile(from, to, constants.COPYFILE_EXCL)
    const [original, copied] = await Promise.all([digest(from), digest(to)])
    if (original !== copied) throw new Error(`复制校验失败：${rel}`)
    await chmod(to, info.mode & 0o777)
  } else throw new Error(`无法迁移此类型的文件：${rel}`)
  await utimes(to, info.atime, info.mtime)
}

/** The pointer stays in the local Electron profile. No custom disk is ever created on startup. */
export class DataDirectories {
  private file: string
  constructor(
    userData: string,
    private initialPath: string,
    private fixedReason?: string,
  ) {
    this.file = join(userData, 'data-location.json')
  }

  private async read(): Promise<Locations> {
    if (this.fixedReason) return empty()
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'))
      if (value?.version !== 1 || !validLocation(value.active) || !validLocation(value.pending))
        throw new Error('数据目录设置格式不正确')
      return { active: value.active, pending: value.pending }
    } catch (error) {
      if (missing(error)) return empty()
      throw new Error(`无法读取数据目录设置 ${this.file}：${(error as Error).message}`)
    }
  }

  private async save(locations: Locations) {
    const tmp = this.file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(tmp, JSON.stringify({ version: 1, ...locations }), {
        mode: 0o600,
        flush: true,
      })
      await rename(tmp, this.file)
    } finally {
      await rm(tmp, { force: true })
    }
  }

  async status(): Promise<DesktopDataDirectory> {
    const { active, pending } = await this.read()
    return {
      path: active?.path ?? this.initialPath,
      pending: pending?.path ?? null,
      fixedReason: this.fixedReason,
    }
  }

  async current() {
    const { active } = await this.read()
    if (!active) return { path: this.initialPath, id: undefined }
    if (!(await identified(active.path, active.id)))
      throw new Error(
        `找不到已配置的 Plein 数据。请连接原磁盘并确认目录可读，再重新启动：${active.path}`,
      )
    return active
  }

  async schedule(destination: string) {
    if (this.fixedReason) throw new Error(this.fixedReason)
    const state = await this.read()
    if (state.pending) throw new Error('已有待迁移目录')
    const source = await realpath((await this.current()).path)
    if (!isAbsolute(destination) || !basename(destination))
      throw new Error('请选择新数据文件夹的位置和名称')
    const path = join(await realpath(dirname(destination)), basename(destination))
    if (within(source, path) || within(path, source))
      throw new Error('新旧数据目录不能相同或互相包含')
    if (await exists(path)) throw new Error(`目标已存在，请选择其他位置：${path}`)
    await checkMigrationProjects(source, path, false)
    const pending = { path, id: randomUUID() }
    // Reserve on the chosen volume now. An empty mount point or another disk with the
    // same name after restart will not carry this identity.
    const stage = stagePath(pending)
    await mkdir(stage, { mode: 0o700 })
    try {
      await writeFile(join(stage, marker), pending.id, { flag: 'wx', mode: 0o600 })
      await this.save({ ...state, pending })
    } catch (error) {
      await rm(stage, { recursive: true, force: true })
      throw error
    }
    return this.status()
  }

  async cancel() {
    const state = await this.read()
    if (state.pending) {
      const stage = stagePath(state.pending)
      if (await identified(stage, state.pending.id)) await rm(stage, { recursive: true })
      await this.save({ ...state, pending: null })
    }
    return this.status()
  }

  /** Called before opening SQLite or starting any writers. The source stays intact on all paths. */
  async migrate() {
    const { active, pending } = await this.read()
    if (!pending) return
    const stage = stagePath(pending)
    if (await identified(pending.path, pending.id)) {
      await checkMigrationProjects(pending.path, await realpath(pending.path), true)
    } else {
      if (!(await identified(stage, pending.id)))
        throw new Error(`请连接选择迁移时的磁盘：${dirname(pending.path)}`)
      if (await exists(pending.path)) throw new Error(`目标已存在：${pending.path}`)
      const source = await realpath((await this.current()).path)
      if (within(source, await realpath(stage))) throw new Error('目标位于原数据目录内')
      if (!active && (await exists(join(source, marker))))
        throw new Error('原数据目录含有同名目录标识文件')
      if (!(await lstat(join(source, 'plein.db'))).isFile())
        throw new Error('原数据目录缺少 Plein 数据库')
      // 选定目标后仍然可以关联新项目，复制之前须重新读取全部绑定。
      await checkMigrationProjects(
        source,
        join(await realpath(dirname(pending.path)), basename(pending.path)),
        true,
      )
      const copy = join(stage, 'data')
      // A previous process may have stopped halfway through copying into its reservation.
      await rm(copy, { recursive: true, force: true })
      try {
        await copyTree(source, copy)
        const databasePath = join(copy, 'plein.db')
        await access(databasePath, constants.W_OK)
        const db = new DatabaseSync(databasePath)
        try {
          // Verify SQLite can acquire a writer lock on the selected filesystem before switching.
          db.exec('BEGIN IMMEDIATE; ROLLBACK')
          if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
            throw new Error('迁移副本的 SQLite 完整性检查失败')
          db.prepare('SELECT 1 FROM canvases LIMIT 1').get()
        } finally {
          db.close()
        }
        await writeFile(join(copy, marker), pending.id, { flag: 'wx', mode: 0o600, flush: true })
        if (await exists(pending.path)) throw new Error(`目标已存在：${pending.path}`)
        await rename(copy, pending.path)
      } catch (error) {
        await rm(copy, { recursive: true, force: true })
        throw error
      }
    }
    // A crash after publishing the verified directory can resume at the pointer switch.
    if (await identified(stage, pending.id)) await rm(stage, { recursive: true })
    await this.save({ active: pending, pending: null })
  }
}
