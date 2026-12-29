import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it, vi } from 'vite-plus/test'
import { AssetStore } from '../assets/store'
import { wrapDb } from '../storage/db'
import { Rooms, sqliteDocStore } from '../sync/rooms'
import { filesIn } from './files'
import { MaintenanceService } from './service'

// 仅模拟维护目录树，避免在磁盘上创建十四万个文件。
const tree = vi.hoisted(() => ({
  root: '',
  paths: new Map<string, { dirs?: string[]; files?: string[] }>(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  const entry = (name: string, directory: boolean) => ({
    name,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  })
  return {
    ...fs,
    readdir: (path: string, ...args: []) => {
      const folder = tree.paths.get(path)
      if (!folder) return fs.readdir(path, ...args)
      return [
        ...(folder.dirs ?? []).map((name) => entry(name, true)),
        ...(folder.files ?? []).map((name) => entry(name, false)),
      ]
    },
    lstat: (path: string, ...args: []) => {
      if (tree.root && path.startsWith(tree.root)) {
        const directory = tree.paths.has(path)
        if (!directory && !path.endsWith('.bin'))
          return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }))
        return Promise.resolve({
          size: 7,
          mtimeMs: 1,
          isSymbolicLink: () => false,
          isDirectory: () => directory,
        })
      }
      return fs.lstat(path, ...args)
    },
  }
})

it('七份各两万文件的备份能完整枚举并流式累计空间', async () => {
  const root = join('/virtual', 'maintenance-fixture')
  tree.root = root
  const files = Array.from({ length: 20_000 }, (_, i) => i + '.bin')
  const backups = Array.from({ length: 7 }, (_, i) => String(i))
  tree.paths.set(root, { dirs: ['maintenance'] })
  tree.paths.set(join(root, 'maintenance'), { dirs: ['backups'] })
  tree.paths.set(join(root, 'maintenance', 'backups'), { dirs: backups })
  for (const name of backups) tree.paths.set(join(root, 'maintenance', 'backups', name), { files })
  const db = wrapDb(new Database(':memory:'))
  const rooms = new Rooms(sqliteDocStore(db))
  try {
    expect((await filesIn(root)).files).toHaveLength(140_000)
    const service = new MaintenanceService({
      db,
      rooms,
      assets: new AssetStore(root, db, 1),
      dataDir: root,
    })
    expect(await service.space()).toMatchObject({ total: 980_000, backups: 980_000, other: 0 })
  } finally {
    rooms.closeAll()
    db.$client.close()
    tree.paths.clear()
    tree.root = ''
  }
})
