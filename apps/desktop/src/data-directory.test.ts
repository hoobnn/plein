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
