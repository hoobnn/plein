import {
  access,
  chmod,
  mkdir,
  mkdtemp,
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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vite-plus/test'
import { DataDirectories } from './data-directory'

async function fixture() {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'plein-location-')))
  onTestFinished(() => rm(profile, { recursive: true, force: true }))
  const source = join(profile, 'data')
  const disk = join(profile, '外置 磁盘')
  const target = join(disk, 'Plein Data')
  const pointer = join(profile, 'data-location.json')
  await mkdir(source)
  await mkdir(disk)
  const db = new DatabaseSync(join(source, 'plein.db'))
  db.exec("CREATE TABLE canvases(title TEXT); INSERT INTO canvases VALUES ('开场')")
  db.close()
  const open = () => new DataDirectories(profile, source)
  return { profile, source, disk, target, pointer, open }
}

it('完整迁移 SQLite、维护目录、隐藏文件、内部链接和文件时间，重新启动仍使用该盘', async () => {
  const { source, disk, target, open } = await fixture()
  const rel = 'maintenance/backups/first'
  await mkdir(join(source, rel), { recursive: true })
  await writeFile(join(source, rel, 'manifest.json'), 'a backup')
  await writeFile(join(source, '.custom'), '自定义插件数据', { mode: 0o700 })
  await utimes(join(source, '.custom'), 100, 100)
  await symlink(join(source, '.custom'), join(source, 'internal'))
  expect((await open().schedule(target)).pending).toBe(target)
  expect((await open().current()).path).toBe(source)
  await open().migrate()
  expect((await open().current()).path).toBe(target)
  expect((await open().status()).pending).toBeNull()
  await rename(source, source + '-original')
  expect(await readFile(join(target, 'internal'), 'utf8')).toBe('自定义插件数据')
  expect(await readFile(join(target, rel, 'manifest.json'), 'utf8')).toBe('a backup')
  expect((await stat(join(target, '.custom'))).mtimeMs).toBe(100_000)
  const db = new DatabaseSync(join(target, 'plein.db'), { readOnly: true })
  try {
    expect(db.prepare('SELECT title FROM canvases').get()?.title).toBe('开场')
  } finally {
    db.close()
  }
  await rename(disk, disk + '-ejected')
  await expect(open().current()).rejects.toThrow('连接原磁盘')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'plein.db'), 'wrong volume')
  await expect(open().current()).rejects.toThrow('连接原磁盘')
})

it('取消或选择嵌套、符号链接别名、已有目录均不覆盖数据', async () => {
  const { profile, source, disk, target, open } = await fixture()
  const alias = join(profile, '别名')
  await symlink(source, alias, 'dir')
  await expect(open().schedule(join(alias, 'nested'))).rejects.toThrow('互相包含')
  await open().schedule(target)
  expect((await open().cancel()).path).toBe(source)
  expect(await readdir(disk)).toEqual([])
  await mkdir(target)
  await writeFile(join(target, 'existing'), 'keep')
  await expect(open().schedule(target)).rejects.toThrow('目标已存在')
  expect(await readFile(join(target, 'existing'), 'utf8')).toBe('keep')
})

function bindProjects(source: string, ...paths: string[]) {
  const db = new DatabaseSync(join(source, 'plein.db'))
  try {
    db.exec('CREATE TABLE project_directories(path TEXT NOT NULL)')
    for (const path of paths) db.prepare('INSERT INTO project_directories VALUES (?)').run(path)
  } finally {
    db.close()
  }
}

it('选择数据目录会检查所有项目的受管副本，允许同级独立目录', async () => {
  const { profile, source, disk, target, open } = await fixture()
  const managed = join(disk, 'Plein')
  await mkdir(managed)
  const alias = join(profile, '项目副本别名')
  await symlink(managed, alias, 'dir')
  bindProjects(source, join(profile, '离线项目'), disk)
  await expect(open().schedule(join(alias, 'Plein Data'))).rejects.toThrow('项目目录重叠')
  expect((await open().status()).pending).toBeNull()
  expect(await readdir(managed)).toEqual([])
  await open().schedule(target)
  await open().migrate()
  expect((await open().current()).path).toBe(target)
  const db = new DatabaseSync(join(target, 'plein.db'), { readOnly: true })
  try {
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_directories').get()?.n).toBe(2)
  } finally {
    db.close()
  }
})

it('选择后新绑定的项目会在重启迁移时重新检查，保留原目录且可取消', async () => {
  const { source, disk, open } = await fixture()
  const managed = join(disk, 'Plein')
  const target = join(managed, 'Plein Data')
  await mkdir(managed)
  await open().schedule(target)
  bindProjects(source, disk)
  await expect(open().migrate()).rejects.toThrow('项目目录重叠')
  await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await open().current()).path).toBe(source)
  expect((await open().cancel()).pending).toBeNull()
  expect(await readdir(managed)).toEqual([])
})

it.each(['restored', 'restore-staging'])('待恢复副本 %s 中的项目目录同样不可重叠', async (root) => {
  const { source, disk, open } = await fixture()
  const managed = join(disk, 'Plein')
  const target = join(managed, 'Plein Data')
  await mkdir(managed)
  const stage = root + '/6b84433f-629e-4828-8fff-ebe1f4697cba'
  const restored = join(source, 'maintenance', stage)
  const request = join(source, 'maintenance/pending-restore.json')
  await mkdir(restored, { recursive: true })
  bindProjects(restored, disk)
  await writeFile(request, JSON.stringify({ version: 1, stage }))
  await expect(open().schedule(target)).rejects.toThrow('项目目录重叠')
  expect(await readdir(managed)).toEqual([])
})

it('选择时读取活跃 WAL，离线检查不会在原目录重新生成 WAL 文件', async () => {
  const { source, disk, target, open } = await fixture()
  const managed = join(disk, 'Plein')
  await mkdir(managed)
  const db = new DatabaseSync(join(source, 'plein.db'))
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE project_directories(path TEXT NOT NULL)')
    db.prepare('INSERT INTO project_directories VALUES (?)').run(disk)
    await expect(open().schedule(join(managed, 'Plein Data'))).rejects.toThrow('项目目录重叠')
    await open().schedule(target)
  } finally {
    db.close()
  }
  expect(await readdir(source)).toEqual(['plein.db'])
  await open().migrate()
  expect(await readdir(source)).toEqual(['plein.db'])
})

it('恢复中途被中断时先在原目录完成恢复，再允许迁移', async () => {
  const { source, target, open } = await fixture()
  await open().schedule(target)
  await mkdir(join(source, 'maintenance'))
  await writeFile(join(source, 'maintenance/restore-in-progress.json'), '{}')
  await expect(open().migrate()).rejects.toThrow('完成未结束的数据恢复')
  expect((await open().cancel()).path).toBe(source)
})

it('待迁移时拔盘或换同名盘会拒绝复制，原磁盘接回后可重试', async () => {
  const { disk, target, open } = await fixture()
  await open().schedule(target)
  await rename(disk, disk + '-unplugged')
  await mkdir(disk)
  await expect(open().migrate()).rejects.toThrow('连接选择迁移时的磁盘')
  expect(await readdir(disk)).toEqual([])
  await rm(disk, { recursive: true })
  await rename(disk + '-unplugged', disk)
  await open().migrate()
  expect((await open().current()).path).toBe(target)
})

it('外部链接和损坏数据库阻止发布，修复后从原目录重试', async () => {
  const { profile, source, target, open } = await fixture()
  await symlink(profile, join(source, 'outside'), 'dir')
  await open().schedule(target)
  await expect(open().migrate()).rejects.toThrow('outside')
  const db = join(source, 'plein.db')
  await rm(join(source, 'outside'))
  await rename(db, db + '.bak')
  await writeFile(db, 'not a sqlite database')
  await expect(open().migrate()).rejects.toThrow()
  expect((await open().current()).path).toBe(source)
  await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' })
  await rename(db + '.bak', db)
  await open().migrate()
  expect((await open().current()).path).toBe(target)
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  '副本数据库只读时不会切换目录，恢复写权限后可以重试',
  async () => {
    const { source, target, open } = await fixture()
    const file = join(source, 'plein.db')
    await chmod(file, 0o400)
    await open().schedule(target)
    await expect(open().migrate()).rejects.toMatchObject({ code: 'EACCES' })
    expect((await open().current()).path).toBe(source)
    await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' })
    await chmod(file, 0o600)
    await open().migrate()
    expect((await open().current()).path).toBe(target)
  },
)

it('复制中断会清理暂存重做，发布与写入指针之间中断可继续，不重复复制', async () => {
  const { disk, target, pointer, open } = await fixture()
  await open().schedule(target)
  const before = await readFile(pointer)
  const [reservation] = await readdir(disk)
  await mkdir(join(disk, reservation!, 'data'))
  await writeFile(join(disk, reservation!, 'data', 'partial'), 'half')
  await open().migrate()
  await expect(access(join(target, 'partial'))).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(pointer, before)
  await open().migrate()
  expect((await open().current()).path).toBe(target)
})

it('损坏的本机指针会提示错误；固定运行目录优先于用户设置', async () => {
  const { profile, source, disk, pointer, open } = await fixture()
  await writeFile(pointer, '{')
  await expect(open().current()).rejects.toThrow('无法读取数据目录设置')
  const fixed = new DataDirectories(profile, source, '固定目录')
  expect((await fixed.current()).path).toBe(source)
  await expect(fixed.schedule(disk)).rejects.toThrow('固定目录')
})
