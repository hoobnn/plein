import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, renameSync, unlinkSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import {
  MaintenanceSettings,
  type BackupDeletion,
  type BackupRestored,
  type CleanupPreview,
  type CleanupResult,
  type DataSpace,
  type LocalBackup,
  type MaintenanceStatus,
  type RestoreScheduled,
  type SymlinkCleanupPreview,
} from '@plein/protocol'
import * as Y from 'yjs'
import { z } from 'zod'
import { type AssetStore, UploadTooLargeError } from '../assets/store'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { documentReferences, readCanvas, readDocument } from '../media-index/references'
import { backupInfo, backupManifest, restoreBackup, writeBackup } from './backup'
import { clearPendingRestore, readPendingRestore, writePendingRestore } from './pending-restore'
import { atomicJson, assertInsideDataDir, filesIn, jsonFile, scanTree } from './files'
import { inspectLink, linkIdentity } from './symlinks'

const DAY = 86_400_000
const TTL = 10 * 60_000
const HASH = /^[0-9a-f]{64}$/
const IDS = /^[0-9a-f-]{36}$/
const State = z.object({
  settings: MaintenanceSettings,
  lastAttemptAt: z.number().nullable().default(null),
  lastBackupAt: z.number().nullable().default(null),
  lastError: z.string().nullable().default(null),
  nextBackupAt: z.number().nullable().default(null),
})
const AssetRow = z.object({
  id: z.string().regex(HASH),
  owner_id: z.string(),
  kind: z.string(),
  mime: z.string(),
  name: z.string(),
  size: z.number(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  duration: z.number().nullable(),
  variants: z.string(),
  created_at: z.number(),
  scope: z.enum(['media', 'preset', 'both']).default('media'),
})
type AssetRow = z.infer<typeof AssetRow>
const DiskFile = z.object({
  path: z.string().regex(/^assets\/[0-9a-f]{2}\/[0-9a-f]{64}(?:\.[a-z0-9.-]+)?$/),
  bytes: z.number(),
  mtime: z.number(),
})
const Candidate = z.object({
  id: z.string().regex(HASH),
  rows: z.array(AssetRow).min(1),
  files: z.array(DiskFile),
})
type Candidate = z.infer<typeof Candidate>
const Trash = z.object({
  id: z.string().uuid(),
  createdAt: z.number(),
  expiresAt: z.number(),
  state: z.enum(['pending', 'ready']),
  items: z.array(Candidate),
})
type Trash = z.infer<typeof Trash>
type Plan = { preview: CleanupPreview; revision: string; candidates: Candidate[] }
type LinkPlan = {
  expiresAt: number
  revision: string
  links: Array<{ path: string; identity: string; assetId?: string }>
}

export class MaintenanceError extends Error {
  constructor(
    readonly code:
      | 'maintenance_busy'
      | 'changed'
      | 'expired'
      | 'not_found'
      | 'invalid'
      | 'unreadable',
    message: string,
  ) {
    super(message)
  }
}

export interface MaintenanceDeps {
  db: DB
  rooms: Rooms
  assets: AssetStore
  dataDir: string
  /** 测试时推进时钟；生产使用 Date.now。 */
  now?: () => number
}

export async function createMaintenanceService(deps: MaintenanceDeps) {
  const service = new MaintenanceService(deps)
  await service.init()
  return service
}

/** 所有维护限定在本机模式；不依赖可重建的 media_sources 作为删除依据。 */
export class MaintenanceService {
  private root: string
  private state = State.parse({ settings: {} })
  private operation: MaintenanceStatus['running'] = null
  private plans = new Map<string, Plan>()
  private linkPlans = new Map<string, LinkPlan>()
  private timer: NodeJS.Timeout | null = null
  private closed = false
  private current: Promise<unknown> | null = null
  private now: () => number
  /** 符号链接与不可读目录的扫描结果；全量遍历有开销，短缓存并随维护操作失效。 */
  private symlinkReport: { at: number; symlinks: string[]; unreadableDirs: string[] } | null = null

  constructor(private deps: MaintenanceDeps) {
    this.root = join(deps.dataDir, 'maintenance')
    this.now = deps.now ?? Date.now
  }

  async init() {
    await assertInsideDataDir(this.deps.dataDir, 'maintenance')
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await chmod(this.root, 0o700)
    for (const dir of ['backups', 'trash', 'restored']) {
      const path = join(this.root, dir)
      await assertInsideDataDir(this.deps.dataDir, `maintenance/${dir}`)
      await mkdir(path, { recursive: true, mode: 0o700 })
      await chmod(path, 0o700)
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          (/^\.[0-9a-f-]{36}\.part$/.test(entry.name) ||
            /^\.purging-[0-9a-f-]{36}$/.test(entry.name) ||
            /^[0-9a-f-]{36}\.[0-9a-f-]{36}\.part$/.test(entry.name))
        )
          await rm(join(path, entry.name), { recursive: true, force: true })
      }
    }
    let settingsLoaded = false
    try {
      this.state = State.parse(await jsonFile(join(this.root, 'state.json')))
      settingsLoaded = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.state.lastError = '维护设置读取失败，已使用默认设置；请重新保存。'
    }
    // 中断的回收操作先恢复，防止数据库或文档指向已移动的文件。
    for (const trash of await this.trashManifests())
      if (trash.state === 'pending') await this.restoreTrashFiles(trash)
    // A settings save may have committed just before the process stopped pruning.
    if (settingsLoaded) {
      try {
        await this.pruneBackups()
      } catch (error) {
        this.state.lastError = `备份清理失败：${(error as Error).message}`
      }
    }
    if (this.state.settings.autoBackup && this.state.nextBackupAt == null)
      this.state.nextBackupAt = this.now() + this.state.settings.intervalHours * 3_600_000
    await this.saveState()
    this.timer = setInterval(() => {
      void this.tick().catch((e) => console.error('[maintenance]', e))
    }, 60_000)
    this.timer.unref()
  }

  /** 等进行中的维护结束后才能关 SQLite；不会在进程关闭时再创建备份。 */
  async close() {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.current?.catch(() => {})
  }

  private saveState() {
    return atomicJson(join(this.root, 'state.json'), this.state)
  }
  private async perform<T>(
    kind: NonNullable<MaintenanceStatus['running']>,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.closed || this.operation || this.deps.assets.activity.busy)
      throw new MaintenanceError('maintenance_busy', '素材正在写入或另一项维护尚未完成，请稍后重试')
    this.operation = kind
    const job = this.deps.assets.activity.exclusive(fn)
    this.current = job
    try {
      return await job
    } finally {
      this.operation = null
      this.current = null
      this.symlinkReport = null
    }
  }

  private async backupList(): Promise<LocalBackup[]> {
    await assertInsideDataDir(this.deps.dataDir, 'maintenance/backups')
    const list: LocalBackup[] = []
    for (const entry of await readdir(join(this.root, 'backups'), { withFileTypes: true })) {
      if (!entry.isDirectory() || !IDS.test(entry.name)) continue
      const dir = join(this.root, 'backups', entry.name)
      try {
        await assertInsideDataDir(
          this.deps.dataDir,
          `maintenance/backups/${entry.name}/manifest.json`,
        )
        const manifest = await backupManifest(dir)
        if (manifest.id !== entry.name) throw new Error('备份编号与目录不符')
        list.push(backupInfo(dir, manifest))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return list.sort((a, b) => b.createdAt - a.createdAt)
  }

  private async protectedBackups() {
    await assertInsideDataDir(this.deps.dataDir, 'maintenance/pending-restore.json')
    const pending = await readPendingRestore(this.deps.dataDir)
    if (!pending && existsSync(join(this.root, 'pending-restore.json')))
      throw new MaintenanceError('unreadable', '无法核对待恢复记录，已保留所有备份')
    return new Set(pending ? [pending.backupId, pending.preRestoreBackupId] : [])
  }

  /** 与自动轮换共用中断回收路径。先把已确认的目录移出清单，启动时可继续删除。 */
  private async purgeBackup(backup: LocalBackup) {
    const relative = `maintenance/backups/${backup.id}`
    await assertInsideDataDir(this.deps.dataDir, relative)
    const purging = join(this.root, 'backups', `.purging-${backup.id}`)
    if (
      !lstatSync(backup.path, { throwIfNoEntry: false })?.isDirectory() ||
      lstatSync(purging, { throwIfNoEntry: false })
    )
      throw new MaintenanceError('changed', '备份目录已变化，请刷新后重试')
    renameSync(backup.path, purging)
    await rm(purging, { recursive: true, force: true })
  }

  async deleteBackups(ids: string[]): Promise<BackupDeletion> {
    const selected = new Set(ids)
    if (!selected.size || ids.some((id) => !IDS.test(id)))
      throw new MaintenanceError('invalid', '请选择要删除的备份')
    return this.perform('cleanup', async () => {
      const backups = (await this.backupList()).filter((backup) => selected.has(backup.id))
      if (backups.length !== selected.size)
        throw new MaintenanceError('not_found', '所选备份已变化，请刷新后重试')
      const keep = await this.protectedBackups()
      if (backups.some((backup) => keep.has(backup.id)))
        throw new MaintenanceError('changed', '待恢复的备份和恢复前快照不能删除')
      for (const backup of backups) await this.purgeBackup(backup)
      return { deleted: backups.length, bytes: backups.reduce((sum, b) => sum + b.bytes, 0) }
    })
  }

  private async pruneBackups(newest?: string) {
    const backups = await this.backupList()
    const limit = this.state.settings.keepBackups
    if (backups.length <= limit) return
    const keep = await this.protectedBackups()
    if (newest) keep.add(newest)
    for (const backup of backups) {
      if (keep.size < limit) keep.add(backup.id)
      if (keep.has(backup.id)) continue
      await this.purgeBackup(backup)
    }
  }
  private async trashManifests(): Promise<Trash[]> {
    const list: Trash[] = []
    for (const entry of await readdir(join(this.root, 'trash'), { withFileTypes: true })) {
      if (!entry.isDirectory() || !IDS.test(entry.name)) continue
      let value: Trash
      try {
        value = Trash.parse(await jsonFile(join(this.root, 'trash', entry.name, 'manifest.json')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (
        value.id !== entry.name ||
        value.items.some(
          (i) =>
            i.rows.some((r) => r.id !== i.id) ||
            i.files.some((f) => !f.path.startsWith(`assets/${i.id.slice(0, 2)}/${i.id}`)),
        )
      )
        throw new Error('回收站清单不合法')
      list.push(value)
    }
    return list.sort((a, b) => b.createdAt - a.createdAt)
  }

  async status(): Promise<MaintenanceStatus> {
    const report = await this.skippedSymlinks()
    try {
      for (const name of ['backups', 'trash', 'pending-restore.json'])
        await assertInsideDataDir(this.deps.dataDir, `maintenance/${name}`)
    } catch (error) {
      // 维护目录本身失效时仍让用户看见原因，不经链接去读取外部清单。
      return {
        ...this.state,
        running: this.operation,
        lastError: (error as Error).message,
        skippedSymlinks: report.symlinks,
        unreadableDirs: report.unreadableDirs,
        backups: [],
        pendingRestore: null,
        trash: [],
      }
    }
    return {
      ...this.state,
      running: this.operation,
      skippedSymlinks: report.symlinks,
      linkedOriginals: this.linkedOriginals(report.symlinks),
      unreadableDirs: report.unreadableDirs,
      backups: await this.backupList(),
      pendingRestore: await this.pendingInfo(),
      trash: (await this.trashManifests()).map((t) => ({
        id: t.id,
        createdAt: t.createdAt,
        assets: t.items.length,
        bytes: t.items.reduce((n, i) => n + i.files.reduce((m, f) => m + f.bytes, 0), 0),
        expiresAt: t.expiresAt,
      })),
    }
  }

  private linkedOriginals(paths: string[]) {
    const originals: NonNullable<MaintenanceStatus['linkedOriginals']> = {}
    if (!paths.length) return originals
    const lookup = this.deps.db.$client.prepare(
      'SELECT id, name, size FROM assets WHERE id = ? LIMIT 1',
    )
    for (const path of paths) {
      const id = path.split('/')[2]
      if (!id || !HASH.test(id) || path !== `assets/${id.slice(0, 2)}/${id}`) continue
      const row = lookup.get(id) as (typeof originals)[string] | undefined
      if (row) originals[path] = row
    }
    return originals
  }

  /** 文件由用户显式选择，内容必须与登记原件一致。替换路径本身，始终不打开链接。 */
  async replaceLinkedOriginal(id: string, body: ReadableStream<Uint8Array>) {
    if (!HASH.test(id)) throw new MaintenanceError('invalid', '素材标识无效')
    const path = `assets/${id.slice(0, 2)}/${id}`
    return this.perform('restore', async () => {
      const { assets, dataDir } = this.deps
      const reported = (await this.skippedSymlinks()).symlinks.includes(path)
      const record = reported && this.linkedOriginals([path])[path]
      const identity = linkIdentity(dataDir, path)
      if (!record || !identity)
        throw new MaintenanceError('changed', '素材链接已变化，请刷新后重试')
      await assertInsideDataDir(dataDir, 'tmp')
      const staged = await assets.stageUpload(body, record.size).catch((error) => {
        if (error instanceof UploadTooLargeError)
          throw new MaintenanceError('invalid', error.message)
        throw error
      })
      const file = lstatSync(dirname(staged.tmpFile), { throwIfNoEntry: false })?.isDirectory()
        ? lstatSync(staged.tmpFile, { bigint: true, throwIfNoEntry: false })
        : null
      if (!file?.isFile() || file.dev !== staged.identity?.dev || file.ino !== staged.identity.ino)
        throw new MaintenanceError('changed', '暂存文件已变化，已停止替换')
      try {
        if (staged.id !== id || staged.size !== record.size || file.size !== BigInt(record.size))
          throw new MaintenanceError('invalid', '所选文件与登记的原件不一致，链接已保留。')
        if (linkIdentity(dataDir, path) !== identity)
          throw new MaintenanceError('changed', '素材链接已变化，已停止替换')
        renameSync(staged.tmpFile, assets.originalPath(id))
      } catch (error) {
        await rm(staged.tmpFile, { force: true })
        throw error
      }
      this.linkPlans.clear()
      this.plans.clear()
      return { id }
    })
  }

  /**
   * 常规维护跳过符号链接与不可读目录。手动清理链接还须单独预检。
   * maintenance 下是应用自己的备份、回收站和恢复副本，不属于用户放置的条目。
   * 全量遍历有开销，结果缓存 60 秒；备份、清理、恢复等操作结束时由 perform 失效。
   */
  private async skippedSymlinks() {
    if (this.symlinkReport && this.now() - this.symlinkReport.at < 60_000) return this.symlinkReport
    const { symlinks, unreadableDirs } = await scanTree(this.deps.dataDir, '', ['maintenance'])
    this.symlinkReport = {
      at: this.now(),
      symlinks: [...symlinks].sort(),
      unreadableDirs: [...unreadableDirs].sort(),
    }
    return this.symlinkReport
  }

  async previewSymlinks(paths: string[]): Promise<SymlinkCleanupPreview> {
    const reported = new Set((await this.skippedSymlinks()).symlinks)
    if (!paths.length || paths.some((path) => !reported.has(path)))
      throw new MaintenanceError('invalid', '只可选择维护页列出的符号链接')
    const { revision, refs } = await this.references()
    const assets = new Set(
      (
        this.deps.db.$client.prepare('SELECT DISTINCT id FROM assets').all() as { id: string }[]
      ).map((row) => row.id),
    )
    const token = randomUUID()
    const plan: LinkPlan = { expiresAt: this.now() + TTL, revision, links: [] }
    const preview: SymlinkCleanupPreview = { token, paths: [], protected: [], unusedAssets: 0 }
    for (const path of new Set(paths)) {
      const identity = linkIdentity(this.deps.dataDir, path)
      if (!identity) {
        this.symlinkReport = null
        throw new MaintenanceError('changed', '链接已变化或路径不可用，请刷新后重试')
      }
      const { reason, assetId } = inspectLink(path, assets, refs)
      if (reason) {
        preview.protected.push({ path, reason })
        continue
      }
      plan.links.push({ path, identity, assetId })
      preview.paths.push(path)
      if (assetId) preview.unusedAssets++
    }
    for (const [key, entry] of this.linkPlans)
      if (entry.expiresAt <= this.now()) this.linkPlans.delete(key)
    if (plan.links.length) this.linkPlans.set(token, plan)
    return preview
  }

  async cleanupSymlinks(token: string) {
    const plan = this.linkPlans.get(token)
    this.linkPlans.delete(token)
    if (!plan || plan.expiresAt <= this.now())
      throw new MaintenanceError('expired', '链接预检已过期，请重新检查')
    return this.perform('cleanup', async () => {
      this.assertRevision(plan.revision)
      const check = ({ path, identity }: LinkPlan['links'][number]) => {
        if (linkIdentity(this.deps.dataDir, path) !== identity)
          throw new MaintenanceError('changed', '链接或父目录已变化，请重新检查')
      }
      // 先整批复核，再逐条紧邻 unlink 复核。只删除链接，不对其目标做任何操作。
      for (const link of plan.links) check(link)
      const db = this.deps.db.$client
      const remove = db.transaction((link: LinkPlan['links'][number]) => {
        if (link.assetId) {
          db.prepare('DELETE FROM assets WHERE id=?').run(link.assetId)
          db.prepare('DELETE FROM media_sources WHERE asset_id=?').run(link.assetId)
        }
        check(link)
        unlinkSync(join(this.deps.dataDir, link.path))
      })
      for (const link of plan.links) remove(link)
      return { deleted: plan.links.length }
    })
  }

  async settings(input: MaintenanceSettings) {
    await this.perform('settings', async () => {
      const settings = MaintenanceSettings.parse(input)
      const nextState = {
        ...this.state,
        settings,
        nextBackupAt: settings.autoBackup ? this.now() + settings.intervalHours * 3_600_000 : null,
      }
      await atomicJson(join(this.root, 'state.json'), nextState)
      this.state = nextState
      this.plans.clear()
      await this.pruneBackups()
    })
    return this.status()
  }

  async backup(): Promise<LocalBackup> {
    return this.perform('backup', async () => {
      this.state.lastAttemptAt = this.now()
      try {
        await this.saveState()
        const backup = await writeBackup({
          ...this.deps,
          root: join(this.root, 'backups'),
          now: this.now(),
        })
        this.state.lastBackupAt = backup.createdAt
        this.state.lastError = null
        this.state.nextBackupAt = this.state.settings.autoBackup
          ? this.now() + this.state.settings.intervalHours * 3_600_000
          : null
        await this.saveState()
        // 成功后才轮换，失败不触碰已有备份。
        await this.pruneBackups(backup.id)
        return backup
      } catch (error) {
        this.state.lastError = (error as Error).message
        this.state.nextBackupAt = this.state.settings.autoBackup
          ? this.now() + Math.min(15 * 60_000, this.state.settings.intervalHours * 3_600_000)
          : null
        await this.saveState()
        throw error
      }
    })
  }

  /** 调度可在测试中直接触发；忙时保留到期时间，下次再试，不抢占创作任务。 */
  async tick() {
    if (this.closed || this.operation || this.deps.assets.activity.busy) return
    if (lstatSync(this.root, { throwIfNoEntry: false })?.isSymbolicLink()) {
      this.state.lastError = '维护目录是符号链接，已停止操作'
      return
    }
    if (this.state.settings.autoBackup && (this.state.nextBackupAt ?? Infinity) <= this.now()) {
      try {
        await this.backup()
      } catch {
        /* lastError 持久化并在设置里展示 */
      }
    }
    if (!this.closed && !this.operation && !this.deps.assets.activity.busy) {
      try {
        await this.purgeExpiredTrash()
      } catch (error) {
        this.state.lastError = `回收站维护失败：${(error as Error).message}`
        await this.saveState()
      }
    }
  }

  async restoreCopy(id: string): Promise<BackupRestored> {
    if (!IDS.test(id)) throw new MaintenanceError('invalid', '备份编号不合法')
    return this.perform('restore', async () => {
      const backup = (await this.backupList()).find((b) => b.id === id)
      if (!backup) throw new MaintenanceError('not_found', '备份不存在')
      const path = join(this.root, 'restored', randomUUID())
      const missingAssets = await restoreBackup(backup.path, path)
      return { path, restartRequired: true, missingAssets }
    })
  }

  private async pendingInfo(): Promise<MaintenanceStatus['pendingRestore']> {
    const p = await readPendingRestore(this.deps.dataDir)
    return p
      ? {
          backupId: p.backupId,
          backupCreatedAt: p.backupCreatedAt,
          requestedAt: p.requestedAt,
          preRestoreBackupId: p.preRestoreBackupId,
        }
      : null
  }

  /**
   * 应用内恢复：先备份当前数据，再把所选备份校验后生成完整副本并登记，下次启动时替换。
   * 运行中的数据库不会被改动；取消用 cancelRestore。
   */
  async scheduleRestore(id: string): Promise<RestoreScheduled> {
    if (!IDS.test(id)) throw new MaintenanceError('invalid', '备份编号不合法')
    return this.perform('restore', async () => {
      const backup = (await this.backupList()).find((b) => b.id === id)
      if (!backup) throw new MaintenanceError('not_found', '备份不存在')
      // 先校验所选备份，坏备份不该耗掉一次当前数据的备份
      // 登记里的相对路径固定用 /，与校验正则一致，Windows 下也不变
      const stage = posix.join('restored', randomUUID())
      const missingAssets = await restoreBackup(backup.path, join(this.root, stage))
      try {
        // 不走 backup()：它会按保留份数轮换，可能挤掉正要恢复的这份
        const pre = await writeBackup({
          ...this.deps,
          root: join(this.root, 'backups'),
          now: this.now(),
        })
        await clearPendingRestore(this.deps.dataDir, stage)
        const requestedAt = this.now()
        await writePendingRestore(this.deps.dataDir, {
          stage,
          backupId: backup.id,
          backupCreatedAt: backup.createdAt,
          preRestoreBackupId: pre.id,
          requestedAt,
        })
        return {
          restartRequired: true as const,
          backupId: backup.id,
          backupCreatedAt: backup.createdAt,
          preRestoreBackupId: pre.id,
          requestedAt,
          missingAssets,
        }
      } catch (error) {
        await rm(join(this.root, stage), { recursive: true, force: true })
        throw error
      }
    })
  }

  async cancelRestore() {
    await this.perform('restore', async () => {
      await clearPendingRestore(this.deps.dataDir)
      await this.pruneBackups()
    })
  }

  /** 既包含库内写入，也包含50ms缓冲中的Yjs编辑和删除集。 */
  private revision() {
    const hash = createHash('sha256')
    hash.update(String(this.deps.assets.activity.generation))
    hash.update(
      JSON.stringify(this.deps.db.$client.prepare('SELECT total_changes() AS changes').get()),
    )
    hash.update(JSON.stringify(this.deps.db.$client.pragma('data_version')))
    for (const id of this.deps.rooms.loaded().sort())
      hash.update(id).update(Y.encodeSnapshot(Y.snapshot(this.deps.rooms.get(id).doc)))
    return hash.digest('hex')
  }

  private assertRevision(revision: string) {
    if (this.revision() !== revision)
      throw new MaintenanceError('changed', '数据已变化，尚未清理的素材已保留，请重新预检')
  }

  private async references() {
    const revision = this.revision()
    const refs = new Set<string>()
    const scan = (value: unknown) => {
      if (typeof value !== 'string') return
      for (const hit of value.matchAll(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g)) refs.add(hit[0])
    }
    const canvases = this.deps.db.$client.prepare('SELECT id FROM canvases').all() as Array<{
      id: string
    }>
    for (const row of canvases) {
      for (const ref of readCanvas(this.deps.db, this.deps.rooms, row.id, documentReferences))
        refs.add(ref.assetId)
      await setImmediate()
    }
    // 从事实表读取，而非可能处于回填、维修或陈旧状态的来源投影。
    const tables = this.deps.db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>
    for (const { name } of tables) {
      if (
        ['assets', 'media_sources', 'media_index_meta', 'doc_updates'].includes(name) ||
        name.startsWith('sqlite_')
      )
        continue
      const escaped = name.replaceAll('"', '""')
      let count = 0
      for (const raw of this.deps.db.$client.prepare(`SELECT * FROM "${escaped}"`).iterate()) {
        const row = raw as Record<string, unknown>
        for (const value of Object.values(row)) scan(value)
        if (name === 'canvas_checkpoints' && row.state instanceof Uint8Array)
          for (const ref of readDocument(row.state, documentReferences)) refs.add(ref.assetId)
        if (++count % 100 === 0) await setImmediate()
      }
      await setImmediate()
    }
    // 识别journal属于持久任务事实：unknown/pending也必须保护，不能当缓存清理。
    // 传前缀而不是拼接绝对路径，subtitle-recognition 被换成链接时不会跟随。
    const journal = await filesIn(this.deps.dataDir, 'subtitle-recognition')
    // 引用扫描不完整就不能清理：漏读的 journal 可能让在用素材被当成未使用。
    if (journal.unreadableDirs.length)
      throw new MaintenanceError(
        'unreadable',
        `数据目录有不可读的子目录，为避免误删已停止清理：${journal.unreadableDirs.join('、')}`,
      )
    for (const file of journal.files) {
      if (file.path.endsWith('.json'))
        scan(JSON.stringify(await jsonFile(join(this.deps.dataDir, file.path))))
    }
    this.assertRevision(revision)
    return { refs, revision }
  }

  private async scan() {
    // 只为尚未发放token的读操作重建完整快照。50ms画布落盘也会改变revision；
    // 不能复用上一轮引用，或给cleanup的旧token刷新revision。
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.scanOnce()
      } catch (error) {
        if (!(error instanceof MaintenanceError) || error.code !== 'changed' || attempt >= 2)
          throw error
      }
    }
  }

  private async scanOnce() {
    if (this.deps.assets.activity.busy)
      throw new MaintenanceError('maintenance_busy', '素材正在写入，请稍后预检')
    const reference = await this.references()
    const rows = this.deps.db.$client
      .prepare('SELECT * FROM assets ORDER BY id,owner_id')
      .all() as AssetRow[]
    const disk = (await filesIn(this.deps.dataDir, 'assets')).files
    const cutoff = this.now() - this.state.settings.unusedDays * DAY
    const groups = new Map<string, Candidate>()
    for (const row of rows) {
      if (!HASH.test(row.id)) throw new Error('资产编号不合法，清理已停止')
      let item = groups.get(row.id)
      if (!item) {
        item = { id: row.id, rows: [], files: [] }
        groups.set(row.id, item)
      }
      item.rows.push(row)
    }
    for (const file of disk) {
      const id = file.path.split('/')[2]?.split('.')[0]
      if (id && DiskFile.safeParse(file).success) groups.get(id)?.files.push(file)
    }
    const candidates = [...groups.values()].filter(
      (item) =>
        !reference.refs.has(item.id) &&
        item.rows.every((r) => r.created_at < cutoff) &&
        item.files.length > 0 &&
        item.files.every((f) => f.mtime < cutoff),
    )
    this.assertRevision(reference.revision)
    return { ...reference, groups, disk, candidates }
  }

  async space(): Promise<DataSpace> {
    const scan = await this.scan()
    const files = (await filesIn(this.deps.dataDir)).files
    const out: DataSpace = {
      total: 0,
      database: 0,
      originals: 0,
      derivatives: 0,
      temporary: 0,
      backups: 0,
      trash: 0,
      restored: 0,
      other: 0,
      assets: scan.groups.size,
      referencedAssets: [...scan.groups.keys()].filter((id) => scan.refs.has(id)).length,
      unusedAssets: scan.candidates.length,
      reclaimableBytes: scan.candidates.reduce(
        (n, c) => n + c.files.reduce((m, f) => m + f.bytes, 0),
        0,
      ),
    }
    for (const file of files) {
      const kind = /^plein\.db(?:-|$)/.test(file.path)
        ? 'database'
        : file.path.startsWith('assets/')
          ? /\/[0-9a-f]{64}$/.test(file.path)
            ? 'originals'
            : 'derivatives'
          : file.path.startsWith('tmp/')
            ? 'temporary'
            : file.path.startsWith('maintenance/backups/')
              ? 'backups'
              : file.path.startsWith('maintenance/trash/')
                ? 'trash'
                : file.path.startsWith('maintenance/restored/')
                  ? 'restored'
                  : 'other'
      out.total += file.bytes
      out[kind] += file.bytes
    }
    return out
  }

  async preview(): Promise<CleanupPreview> {
    const scan = await this.scan()
    const token = randomUUID(),
      expiresAt = this.now() + TTL
    const preview: CleanupPreview = {
      token,
      expiresAt,
      assets: scan.candidates.length,
      bytes: scan.candidates.reduce((n, c) => n + c.files.reduce((m, f) => m + f.bytes, 0), 0),
      unusedDays: this.state.settings.unusedDays,
      protectedAssets: [...scan.groups.keys()].filter((id) => scan.refs.has(id)).length,
    }
    for (const [key, plan] of this.plans)
      if (plan.preview.expiresAt < this.now()) this.plans.delete(key)
    this.plans.set(token, { preview, revision: scan.revision, candidates: scan.candidates })
    return preview
  }

  async cleanup(token: string): Promise<CleanupResult> {
    const plan = this.plans.get(token)
    this.plans.delete(token)
    if (!plan || plan.preview.expiresAt < this.now())
      throw new MaintenanceError('expired', '预检已过期，请重新检查')
    return this.perform('cleanup', async () => {
      this.assertRevision(plan.revision)
      const id = randomUUID(),
        createdAt = this.now(),
        expiresAt = createdAt + this.state.settings.trashDays * DAY
      if (!plan.candidates.length) return { id: null, assets: 0, bytes: 0, expiresAt }
      const dir = join(this.root, 'trash', id)
      // 回收站目录与清单写入之前先确认 maintenance、maintenance/trash 层没有链接。
      await assertInsideDataDir(this.deps.dataDir, `maintenance/trash/${id}`)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const trash: Trash = { id, createdAt, expiresAt, state: 'pending', items: plan.candidates }
      await atomicJson(join(dir, 'manifest.json'), trash)
      try {
        // 目录预先异步建立；最终校验 + rename + 元数据事务之间不让出事件循环。
        for (const item of trash.items)
          for (const file of item.files)
            await mkdir(dirname(join(dir, file.path)), { recursive: true, mode: 0o700 })
        for (const item of trash.items) {
          // 异步的逐层路径检查全部先行；随后的让出窗口之后，同步复核 revision
          // 与文件状态，紧跟着移动和事务，中间不再让出事件循环。检查窗口里
          // 的编辑会被同步复核拦下，不会被吸收进 plan.revision。
          for (const file of item.files) {
            await assertInsideDataDir(this.deps.dataDir, file.path)
            await assertInsideDataDir(dir, file.path)
          }
          await setImmediate()
          this.assertRevision(plan.revision)
          for (const file of item.files) {
            const stat = lstatSync(join(this.deps.dataDir, file.path))
            if (!stat.isFile() || stat.size !== file.bytes || stat.mtimeMs !== file.mtime)
              throw new MaintenanceError('changed', '素材文件已变化，请重新预检')
          }
          this.deps.db.$client.transaction(() => {
            for (const file of item.files)
              renameSync(join(this.deps.dataDir, file.path), join(dir, file.path))
            this.deps.db.$client.prepare('DELETE FROM assets WHERE id=?').run(item.id)
            this.deps.db.$client.prepare('DELETE FROM media_sources WHERE asset_id=?').run(item.id)
          })()
          // 走到这里说明复核通过，之后的变更只包含本事务自己的元数据删除。
          plan.revision = this.revision()
        }
        trash.state = 'ready'
        await atomicJson(join(dir, 'manifest.json'), trash)
        return { id, assets: trash.items.length, bytes: plan.preview.bytes, expiresAt }
      } catch (error) {
        await this.restoreTrashFiles(trash)
        throw error
      }
    })
  }

  private async restoreTrashFiles(trash: Trash) {
    const root = join(this.root, 'trash', trash.id)
    for (const item of trash.items)
      for (const file of item.files) {
        const source = join(root, file.path),
          target = join(this.deps.dataDir, file.path)
        // 源和目标都从 dataDir 起逐层检查：maintenance、maintenance/trash、
        // 批次目录本身被换成链接时，读取和恢复都不得穿过；
        // 必须在 mkdir 之前检查：穿过链接的 mkdir 本身就会在目录外落文件。
        await assertInsideDataDir(this.deps.dataDir, `maintenance/trash/${trash.id}/${file.path}`)
        await assertInsideDataDir(this.deps.dataDir, file.path)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        const sourceExists = await lstat(source).then(
          () => true,
          (e: NodeJS.ErrnoException) => {
            if (e.code === 'ENOENT') return false
            throw e
          },
        )
        if (sourceExists) {
          const targetExists = await lstat(target).then(
            () => true,
            (e: NodeJS.ErrnoException) => {
              if (e.code === 'ENOENT') return false
              throw e
            },
          )
          if (!targetExists) await rename(source, target)
        } else if (!existsSync(target)) throw new Error(`回收站和素材目录都缺少文件：${file.path}`)
      }
    this.deps.db.$client.transaction(() => {
      const insert = this.deps.db.$client.prepare(
        'INSERT OR IGNORE INTO assets(id,owner_id,kind,mime,name,size,width,height,duration,variants,created_at,scope) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      for (const item of trash.items)
        for (const row of item.rows)
          insert.run(
            row.id,
            row.owner_id,
            row.kind,
            row.mime,
            row.name,
            row.size,
            row.width,
            row.height,
            row.duration,
            row.variants,
            row.created_at,
            row.scope,
          )
    })()
    await rm(root, { recursive: true, force: true })
  }

  async restoreTrash(id: string) {
    return this.perform('restore', async () => {
      const trash = (await this.trashManifests()).find((t) => t.id === id)
      if (!trash) throw new MaintenanceError('not_found', '回收记录不存在')
      // pending 状态的清单改写同样不得穿过 maintenance、trash 层的链接。
      await assertInsideDataDir(this.deps.dataDir, `maintenance/trash/${id}`)
      trash.state = 'pending'
      await atomicJson(join(this.root, 'trash', id, 'manifest.json'), trash)
      await this.restoreTrashFiles(trash)
      return { assets: trash.items.length }
    })
  }

  private async purgeExpiredTrash() {
    const expired = (await this.trashManifests()).filter((t) => t.expiresAt <= this.now())
    if (!expired.length) return
    await this.perform('cleanup', async () => {
      for (const trash of expired) {
        const snapshot = await this.references()
        if (trash.items.some((i) => snapshot.refs.has(i.id))) {
          await this.restoreTrashFiles(trash)
          continue
        }
        // 异步的逐层路径检查全部先行；随后的让出窗口之后，同步复核 revision，
        // 紧接着改名并永久删除，中间不再让出事件循环。检查窗口里新增的引用
        // 会被同步复核拦下，批次保留到下次维护重新扫描并恢复。
        await assertInsideDataDir(this.deps.dataDir, `maintenance/trash/${trash.id}`)
        await assertInsideDataDir(this.deps.dataDir, `maintenance/trash/.purging-${trash.id}`)
        await setImmediate()
        this.assertRevision(snapshot.revision)
        const source = join(this.root, 'trash', trash.id),
          target = join(this.root, 'trash', `.purging-${trash.id}`)
        renameSync(source, target)
        await rm(target, { recursive: true, force: true })
      }
    })
  }
}
