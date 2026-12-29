import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { bootServer, tempDir } from '../testing'
import { lockDataDirectory } from './data-lock'

describe('服务数据目录独占', () => {
  it('第二个实例在处理暂存和恢复前失败，首个实例退出后才能接管', async () => {
    const f = await bootServer()
    const { dataDir } = f
    const service = f.server.maintenance!
    const backup = await service.backup()
    await service.scheduleRestore(backup.id)
    const pending = join(dataDir, 'maintenance', 'pending-restore.json')
    const working = join(dataDir, 'tmp', 'working')
    await writeFile(working, 'in use')
    await expect(bootServer({ dataDir })).rejects.toThrow('正在使用此数据目录')
    expect(existsSync(working)).toBe(true)
    expect(existsSync(pending)).toBe(true)
    // 一次获取失败不能释放其他实例的锁，另一目录可以独立启动。
    await expect(bootServer({ dataDir })).rejects.toThrow('正在使用此数据目录')
    await (await bootServer()).close()
    await f.close()
    const second = await bootServer({ dataDir })
    expect(existsSync(pending)).toBe(false)
    await second.close()
  })

  it('独立进程不能同时取得目录锁，进程未显式释放锁退出后也可重新打开', () => {
    const dir = tempDir()
    const child = () =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        const { lockDataDirectory } = await import(process.argv[1])
        try {
          lockDataDirectory(process.argv[2])
          process.stdout.write('acquired')
        } catch (error) {
          if (error.cause?.code !== 'SQLITE_BUSY') throw error
          process.stdout.write('busy')
        }
      `,
          new URL('./data-lock.ts', import.meta.url).href,
          dir,
        ],
        { encoding: 'utf8' },
      )
    const release = lockDataDirectory(dir)
    try {
      expect(child()).toBe('busy')
    } finally {
      release()
    }
    expect(child()).toBe('acquired')
    lockDataDirectory(dir)()
  })

  it('初始化中途失败也会释放锁和数据库', async () => {
    const dataDir = tempDir()
    await expect(
      bootServer({ dataDir, config: { webDist: join(dataDir, 'missing') } }),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    const next = await bootServer({ dataDir })
    await next.close()
  })
})
