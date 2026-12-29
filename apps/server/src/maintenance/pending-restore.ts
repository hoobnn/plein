import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { backupManifest, CONFIGS, type BackupManifest } from './backup'
import { assertInsideDataDir, atomicJson, filesIn, hashFile, jsonFile } from './files'
import { markRestoredWorkspace } from './restored-jobs'

/** SQLite 的运行时文件只随旧库移走，始终从恢复后的数据库重新生成。 */
const MANAGED = [
  'plein.db',
  'plein.db-wal',
  'plein.db-shm',
  'assets',
  'job-outputs',
  'plugins',
  'subtitle-recognition',
  ...CONFIGS,
]
const Pending = z.object({
  version: z.literal(1),
  /** 旧版明确登记过的 restored/<id> 仍可恢复，其余手工副本不归维护服务清理。 */
  stage: z.string().regex(/^(?:restore-staging|restored)\/[0-9a-f-]{36}$/),
  names: z
    .array(z.string())
    .refine(
      (names) =>
        names.includes('plein.db') &&
        new Set(names).size === names.length &&
        names.every((name) => MANAGED.includes(name)),
    ),
  backupId: z.string().uuid(),
  backupCreatedAt: z.number(),
  preRestoreBackupId: z.string().uuid(),
  requestedAt: z.number(),
  /** 登记时从原始备份清单生成，重启不依赖备份目录仍在原位。 */
  checksum: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
})
export type PendingRestore = z.infer<typeof Pending>

/** 首次移动前单独登记。即使 pending 文件丢失，也不允许带着半份恢复结果启动。 */
const Progress = Pending.extend({
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
  original: z.array(z.string()),
  next: z.number().int().min(0).max(MANAGED.length),
  epoch: z.string().uuid(),
})
type Progress = z.infer<typeof Progress>

const pendingFile = (dataDir: string) => join(dataDir, 'maintenance', 'pending-restore.json')

export async function readPendingRestore(dataDir: string): Promise<PendingRestore | null> {
  try {
    return Pending.parse(await jsonFile(pendingFile(dataDir)))
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof z.ZodError ||
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    )
      return null
    throw error
  }
}

function checksum(files: BackupManifest['files']) {
  const entries = files.map((f) => JSON.stringify([f.path, f.bytes, f.sha256]))
  return createHash('sha256').update(entries.sort().join('\n')).digest('hex')
}

async function inventory(dataDir: string, backupId: string) {
  const manifest = await backupManifest(join(dataDir, 'maintenance', 'backups', backupId))
  if (manifest.id !== backupId) throw new Error('备份编号与目录不符')
  return {
    names: [...new Set(manifest.files.map((f) => f.path.split('/')[0]!))],
    checksum: checksum(manifest.files),
  }
}

/** 新登记原子发布后才能清理上一次的暂存。未登记的手工副本永远不在清理范围内。 */
export async function writePendingRestore(
  dataDir: string,
  pending: Omit<PendingRestore, 'version' | 'names' | 'checksum'>,
) {
  const previous = await readPendingRestore(dataDir)
  const expected = await inventory(dataDir, pending.backupId)
  await atomicJson(pendingFile(dataDir), { version: 1, ...expected, ...pending })
  await cleanStaging(dataDir, previous, pending.stage).catch(() => {})
}

async function cleanStaging(dataDir: string, previous: PendingRestore | null, keepStage?: string) {
  const root = join(dataDir, 'maintenance')
  if (previous?.stage.startsWith('restored/') && previous.stage !== keepStage) {
    await assertInsideDataDir(dataDir, `maintenance/${previous.stage}`)
    await rm(join(root, previous.stage), { recursive: true, force: true })
  }
  await assertInsideDataDir(dataDir, 'maintenance/restore-staging')
  const dir = join(root, 'restore-staging')
  for (const name of await directoryEntries(dir)) {
    if (/^[0-9a-f-]{36}$/.test(name) && `restore-staging/${name}` !== keepStage)
      await rm(join(dir, name), { recursive: true, force: true })
  }
}

export async function clearPendingRestore(dataDir: string) {
  const pending = await readPendingRestore(dataDir)
  await rm(pendingFile(dataDir), { force: true })
  await cleanStaging(dataDir, pending)
}

async function directoryEntries(path: string) {
  return new Set(
    await readdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    }),
  )
}

/** replaced 下只留最近两份（目录名是登记时间戳）。 */
async function pruneReplaced(dataDir: string) {
  const root = join(dataDir, 'maintenance', 'replaced')
  const names = [...(await directoryEntries(root))]
    .filter((name) => /^\d+$/.test(name))
    .sort((a, b) => Number(b) - Number(a))
  for (const name of names.slice(2)) await rm(join(root, name), { recursive: true, force: true })
}

/** 包括已换入的条目在内，重算所有待恢复文件的路径、大小和内容摘要。 */
async function verifyCopy(
  progress: Progress,
  stage: string,
  dataDir: string,
  staged: Set<string>,
  present: Set<string>,
  moved: Set<string>,
) {
  const files: BackupManifest['files'] = []
  for (const [i, name] of MANAGED.entries()) {
    const existed = progress.original.includes(name)
    const wanted = progress.names.includes(name)
    const installed = wanted && !staged.has(name)
    const oldMoved = moved.has(name)
    // 只有 next 这一项可以处在移走旧条目、换入新条目、落盘进度三步之间。
    if (
      (oldMoved && !existed) ||
      (i < progress.next && (oldMoved !== existed || installed !== wanted)) ||
      (i > progress.next && (oldMoved || installed)) ||
      (installed && existed && !oldMoved) ||
      present.has(name) !== ((existed && !oldMoved) || installed)
    )
      throw new Error(`恢复进度与磁盘不符：${name}`)
    if (!wanted) continue
    const root = installed ? dataDir : stage
    const stat = await lstat(join(root, name))
    if (stat.isFile()) {
      files.push({ path: name, bytes: stat.size, sha256: await hashFile(join(root, name)) })
    } else if (stat.isDirectory()) {
      const tree = await filesIn(root, name)
      if (tree.symlinks.length || tree.unreadableDirs.length)
        throw new Error(`恢复目录不可用：${name}`)
      for (const { path, bytes } of tree.files)
        files.push({ path, bytes, sha256: await hashFile(join(root, path)) })
    } else throw new Error(`恢复条目不可用：${name}`)
  }
  if (checksum(files) !== progress.checksum) throw new Error('恢复文件清单或内容已变化')
}

/**
 * 在打开数据库之前换入已验证的副本。首次校验不通过时保留原库；
 * 已开始交换后则必须完整恢复才能启动，不能把暂存缺件直接认作已完成。
 */
export async function applyPendingRestore(
  dataDir: string,
  log: (message: string) => void = console.log,
): Promise<boolean> {
  const root = join(dataDir, 'maintenance')
  const journal = join(root, 'restore-in-progress.json')
  await assertInsideDataDir(dataDir, 'maintenance/restore-in-progress.json')
  let progress = await jsonFile(journal)
    .then((value) => Progress.parse(value))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  const pending = progress ?? (await readPendingRestore(dataDir))
  if (!pending) {
    await rm(pendingFile(dataDir), { force: true })
    return false
  }
  const stage = join(root, pending.stage)
  const replaced = join(root, 'replaced', String(pending.requestedAt))
  await assertInsideDataDir(dataDir, `maintenance/${pending.stage}`)
  await assertInsideDataDir(dataDir, `maintenance/replaced/${pending.requestedAt}`)
  const staged = await directoryEntries(stage)
  const present = await directoryEntries(dataDir)
  const moved = await directoryEntries(replaced)
  const interrupted = progress !== null || moved.size > 0
  try {
    if (!progress) {
      const expected = pending.checksum
        ? { names: pending.names, checksum: pending.checksum }
        : await inventory(dataDir, pending.backupId)
      const original = new Set([...moved, ...present].filter((name) => MANAGED.includes(name)))
      let next = 0
      if (moved.has('plein.db')) {
        // 兼容旧版本中断在任意一次 rename 之后的登记，已安装文件仍须逐个验证。
        for (const name of expected.names)
          if (!staged.has(name) && !moved.has(name)) original.delete(name)
        while (next < MANAGED.length) {
          const name = MANAGED[next]!
          if (
            (expected.names.includes(name) && staged.has(name)) ||
            (original.has(name) && !moved.has(name))
          )
            break
          next++
        }
      } else if (!expected.names.every((name) => staged.has(name))) {
        throw new Error('待恢复的暂存副本缺少文件')
      }
      progress = { ...pending, ...expected, original: [...original], next, epoch: randomUUID() }
    }
    await verifyCopy(progress, stage, dataDir, staged, present, moved)
  } catch (error) {
    if (interrupted) throw error
    log(`已忽略恢复请求，保留原数据：${(error as Error).message}`)
    await rm(pendingFile(dataDir), { force: true })
    return false
  }
  await atomicJson(journal, progress)
  await mkdir(replaced, { recursive: true, mode: 0o700 })
  while (progress.next < MANAGED.length) {
    const name = MANAGED[progress.next]!
    if (progress.original.includes(name) && !moved.has(name))
      await rename(join(dataDir, name), join(replaced, name))
    if (progress.names.includes(name) && staged.has(name))
      await rename(join(stage, name), join(dataDir, name))
    progress.next++
    await atomicJson(journal, progress)
  }
  await markRestoredWorkspace(dataDir, progress.epoch)
  await rm(pendingFile(dataDir), { force: true })
  await rm(journal)
  log(`已从备份 ${pending.backupId} 恢复数据，原数据保留在 ${replaced}`)
  await rm(stage, { recursive: true, force: true }).catch(() => {})
  await pruneReplaced(dataDir).catch(() => {})
  return true
}
