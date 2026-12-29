import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'

/**
 * 数据目录里的画布快照、任务和暂存文件只能由一个服务管理。
 * 使用独立 SQLite 文件持有操作系统级的排他锁，进程退出后自动释放。
 * 文件不删除、不随业务库替换，避免两个进程锁住不同的 inode。
 */
export function lockDataDirectory(dataDir: string) {
  mkdirSync(dataDir, { recursive: true })
  const lock = new Database(join(dataDir, '.plein.lock'), { timeout: 0 })
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if ((error as { code?: string }).code === 'SQLITE_BUSY')
      throw new Error(`另一个 Plein 服务正在使用此数据目录，请先关闭它：${dataDir}`, {
        cause: error,
      })
    throw error
  }
  return () => {
    lock.close()
  }
}
