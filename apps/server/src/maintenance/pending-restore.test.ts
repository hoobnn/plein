import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { DATA_DIRECTORY_MARKER } from '@plein/protocol/local-server'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vite-plus/test'
import { bootServer, request } from '../testing'
import { applyPendingRestore, readPendingRestore } from './pending-restore'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})

describe('应用内恢复', () => {
  it('自定义盘缺失或被换盘时拒绝建空库，已移走旧库的中断恢复仍可完成', async () => {
    const f = await bootServer()
    const { dataDir } = f
    const diskId = 'test-volume'
    await writeFile(join(dataDir, DATA_DIRECTORY_MARKER), diskId)
    const backup = await f.server.maintenance!.backup()
    const { requestedAt } = await f.server.maintenance!.scheduleRestore(backup.id)
    await f.close()
    const old = join(dataDir, 'maintenance', 'replaced', String(requestedAt))
    await mkdir(old, { recursive: true })
    const path = join(dataDir, 'plein.db')
    await rename(path, join(old, 'plein.db'))
    await expect(
      bootServer({ dataDir, config: { desktopDataId: 'wrong-volume' } }),
    ).rejects.toThrow('连接')
    expect(existsSync(path)).toBe(false)
    const restored = await bootServer({ dataDir, config: { desktopDataId: diskId } })
    expect((await restored.server.maintenance!.status()).pendingRestore).toBeNull()
    await restored.close()
    await rm(path)
    await expect(bootServer({ dataDir, config: { desktopDataId: diskId } })).rejects.toThrow(
      '缺少数据库',
    )
    expect(existsSync(path)).toBe(false)
  })

  it('登记恢复时先备份当前数据，运行中的数据不动，启动前换入并保留旧数据', async () => {
    const f = await bootServer()
    const { dataDir } = f
    const service = f.server.maintenance!
    await writeFile(join(dataDir, 'providers.json'), '{"v":"old"}')
    const backup = await service.backup()
    await writeFile(join(dataDir, 'providers.json'), '{"v":"new"}')
    f.server.db.$client
      .prepare(
        "INSERT INTO canvases(id,owner_id,title,created_at,updated_at) VALUES('c','local','后加',1,1)",
      )
      .run()
    const before = (await service.status()).backups.length

    const scheduled = await service.scheduleRestore(backup.id)
    expect(scheduled.restartRequired).toBe(true)
    // 恢复前自动多出一份当前数据的备份，且就是登记里记的那份
    const status = await service.status()
    expect(status.backups).toHaveLength(before + 1)
    expect(status.backups.some((b) => b.id === scheduled.preRestoreBackupId)).toBe(true)
    expect(status.pendingRestore?.backupId).toBe(backup.id)
    // 运行中的数据没有被改
    expect(await readFile(join(dataDir, 'providers.json'), 'utf8')).toBe('{"v":"new"}')

    // 模拟下次启动：先关掉服务，再在打开数据库之前替换
    await f.close()
    expect(await applyPendingRestore(dataDir, () => {})).toBe(true)
    expect(await readFile(join(dataDir, 'providers.json'), 'utf8')).toBe('{"v":"old"}')
    const db = new Database(join(dataDir, 'plein.db'), { readonly: true })
    try {
      expect(db.prepare("SELECT id FROM canvases WHERE id='c'").all()).toHaveLength(0)
    } finally {
      db.close()
    }
    expect(await readPendingRestore(dataDir)).toBeNull()
    const replaced = await readdir(
      join(dataDir, 'maintenance', 'replaced', String(scheduled.requestedAt)),
    )
    expect(replaced).toContain('plein.db')
    // 重复启动不再替换
    expect(await applyPendingRestore(dataDir, () => {})).toBe(false)
    expect(await readFile(join(dataDir, 'providers.json'), 'utf8')).toBe('{"v":"old"}')
  })

  it('非法或不存在的备份 id 被拒绝，不登记也不多出备份', async () => {
    const f = await bootServer()
    const service = f.server.maintenance!
    await expect(service.scheduleRestore('../../etc')).rejects.toMatchObject({ code: 'invalid' })
    await expect(
      service.scheduleRestore('00000000-0000-4000-8000-000000000000'),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect((await service.status()).backups).toHaveLength(0)
    expect(await readPendingRestore(f.dataDir)).toBeNull()
  })

  it('取消待恢复会清掉登记和暂存副本；暂存副本丢失时启动忽略恢复请求', async () => {
    const f = await bootServer()
    const service = f.server.maintenance!
    const backup = await service.backup()
    await service.scheduleRestore(backup.id)
    const pending = (await readPendingRestore(f.dataDir))!
    expect(existsSync(join(f.dataDir, 'maintenance', pending.stage))).toBe(true)
    await service.cancelRestore()
    expect(await readPendingRestore(f.dataDir)).toBeNull()
    expect(existsSync(join(f.dataDir, 'maintenance', pending.stage))).toBe(false)

    await service.scheduleRestore(backup.id)
    const again = (await readPendingRestore(f.dataDir))!
    await rm(join(f.dataDir, 'maintenance', again.stage), { recursive: true })
    expect(await applyPendingRestore(f.dataDir, () => {})).toBe(false)
    expect(await readPendingRestore(f.dataDir)).toBeNull()
  })

  it('HTTP 入口：登记返回 201，非法 id 返回 400，取消返回 204', async () => {
    const f = await bootServer()
    const backup = (await (
      await request(f.server, '/api/maintenance/backups', { method: 'POST' })
    ).json()) as { id: string }
    const ok = await request(f.server, `/api/maintenance/backups/${backup.id}/restore`, {
      method: 'POST',
    })
    expect(ok.status).toBe(201)
    expect(((await ok.json()) as { restartRequired: boolean }).restartRequired).toBe(true)
    expect(
      (await request(f.server, '/api/maintenance/backups/not-an-id/restore', { method: 'POST' }))
        .status,
    ).toBe(400)
    expect((await request(f.server, '/api/maintenance/restore', { method: 'DELETE' })).status).toBe(
      204,
    )
  })

  it('安排、改选、取消和登记损坏都不删除已经独立使用的手工副本', async () => {
    const f = await bootServer()
    const service = f.server.maintenance!
    const root = join(f.dataDir, 'maintenance')
    const backup = await service.backup()
    const first = await service.restoreCopy(backup.id)
    const second = await service.restoreCopy(backup.id)
    const marker = join(first.path, 'independent.txt')
    await writeFile(marker, '独立创作')
    const epoch = (dir: string) => readFile(join(dir, 'maintenance', 'sync-epoch'), 'utf8')
    expect(await epoch(first.path)).toMatch(/^[0-9a-f-]{36}$/)
    expect(await epoch(first.path)).not.toBe(await epoch(second.path))
    expect(existsSync(join(backup.path, 'maintenance'))).toBe(false)

    await service.scheduleRestore(backup.id)
    const prior = (await readPendingRestore(f.dataDir))!
    expect(prior.stage).toMatch(/^restore-staging\/[0-9a-f-]{36}$/)
    await service.scheduleRestore(backup.id)
    const next = (await readPendingRestore(f.dataDir))!
    expect(existsSync(join(root, prior.stage))).toBe(false)
    expect(existsSync(join(root, next.stage))).toBe(true)
    await service.cancelRestore()
    expect(existsSync(join(root, next.stage))).toBe(false)

    await service.scheduleRestore(backup.id)
    const orphan = (await readPendingRestore(f.dataDir))!
    await writeFile(join(root, 'pending-restore.json'), '{坏掉')
    await service.cancelRestore()
    expect(existsSync(join(root, 'pending-restore.json'))).toBe(false)
    expect(existsSync(join(root, orphan.stage))).toBe(false)
    expect(await readFile(marker, 'utf8')).toBe('独立创作')
    expect(existsSync(join(second.path, 'plein.db'))).toBe(true)
    expect(existsSync(join(root, 'sync-epoch'))).toBe(false)
  })

  it.each(['数据库', '素材', '配置'])(
    '首次交换前发现%s丢失或被改写，原数据完整保留',
    async (kind) => {
      const f = await bootServer()
      const service = f.server.maintenance!
      const { dataDir } = f
      const asset = await f.server.assets.ingest('local', Readable.from(['X']), {
        name: 'X',
        mime: 'application/octet-stream',
      })
      await writeFile(join(dataDir, 'providers.json'), '{"v":{"settings":{"n":1}}}')
      const backup = await service.backup()
      await writeFile(join(dataDir, 'providers.json'), '{"v":{"settings":{"n":2}}}')
      const extra = await f.server.assets.ingest('local', Readable.from(['Y']), {
        name: 'Y',
        mime: 'application/octet-stream',
      })
      await service.scheduleRestore(backup.id)
      await f.close()
      const stage = join(dataDir, 'maintenance', (await readPendingRestore(dataDir))!.stage)
      if (kind === '数据库') await rm(join(stage, 'plein.db'))
      if (kind === '素材') await rm(join(stage, 'assets', asset.id.slice(0, 2), asset.id))
      if (kind === '配置')
        await writeFile(join(stage, 'providers.json'), '{"v":{"settings":{"n":3}}}')
      expect(await applyPendingRestore(dataDir, () => {})).toBe(false)
      expect(existsSync(join(dataDir, 'maintenance', 'sync-epoch'))).toBe(false)
      expect(await readFile(join(dataDir, 'providers.json'), 'utf8')).toBe(
        '{"v":{"settings":{"n":2}}}',
      )
      const next = await bootServer({ dataDir })
      expect(next.server.db.$client.prepare('SELECT id FROM assets').all()).toHaveLength(2)
      expect(await readFile(next.server.assets.originalPath(extra.id), 'utf8')).toBe('Y')
    },
  )

  it('每次数据移动后都中断，重试校验已换入内容并清除备份中不存在的旧配置', async () => {
    const f = await bootServer()
    const { dataDir } = f
    const service = f.server.maintenance!
    await writeFile(join(dataDir, 'providers.json'), '{"v":"old"}')
    const backup = await service.backup()
    await writeFile(join(dataDir, 'providers.json'), '{"v":"new"}')
    await writeFile(join(dataDir, 'models.json'), '{}')
    const scheduled = await service.scheduleRestore(backup.id)
    await f.close()
    const root = join(dataDir, 'maintenance')
    const old = join(root, 'replaced', String(scheduled.requestedAt))
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const mock = vi.mocked(rename)
    let interrupted = 0
    mock.mockImplementation(async (source, target) => {
      await fs.rename(source, target)
      if ([dataDir, old].includes(dirname(String(target)))) {
        interrupted++
        throw new Error('模拟移动后断电')
      }
    })
    try {
      for (;;) {
        try {
          expect(await applyPendingRestore(dataDir, () => {})).toBe(true)
          break
        } catch (error) {
          expect((error as Error).message).toBe('模拟移动后断电')
          expect(interrupted).toBeLessThan(30)
          expect(existsSync(join(root, 'sync-epoch'))).toBe(false)
          if (interrupted === 2) {
            // 即使登记丢失也要服从持久化进度，且不能接纳被改写的已换入数据库。
            await rm(join(root, 'pending-restore.json'))
            const path = join(dataDir, 'plein.db')
            const installed = await readFile(path)
            await writeFile(path, 'damaged')
            await expect(applyPendingRestore(dataDir, () => {})).rejects.toThrow('内容已变化')
            await writeFile(path, installed)
          }
        }
      }
    } finally {
      mock.mockRestore()
    }
    expect(interrupted).toBeGreaterThanOrEqual(5)
    expect(await readFile(join(dataDir, 'providers.json'), 'utf8')).toBe('{"v":"old"}')
    expect(existsSync(join(dataDir, 'models.json'))).toBe(false)
    expect(existsSync(join(old, 'models.json'))).toBe(true)
    const epoch = await readFile(join(root, 'sync-epoch'), 'utf8')
    expect(epoch).toMatch(/^[0-9a-f-]{36}$/)
    expect(await applyPendingRestore(dataDir)).toBe(false)
    expect(await readFile(join(root, 'sync-epoch'), 'utf8')).toBe(epoch)
  })

  it('旧版登记在换完最后一个新条目后中断，继续把不在备份里的旧配置移走', async () => {
    const f = await bootServer()
    const { dataDir } = f
    const service = f.server.maintenance!
    const backup = await service.backup()
    await writeFile(join(dataDir, 'models.json'), '{}')
    const { requestedAt } = await service.scheduleRestore(backup.id)
    await f.close()
    const root = join(dataDir, 'maintenance')
    const pending = (await readPendingRestore(dataDir))!
    const stage = pending.stage.replace('restore-staging/', 'restored/')
    await rename(join(root, pending.stage), join(root, stage))
    await writeFile(
      join(root, 'pending-restore.json'),
      JSON.stringify({ ...pending, stage, checksum: undefined }),
    )
    const old = join(root, 'replaced', String(requestedAt))
    await mkdir(old, { recursive: true })
    // 旧版在换入配置前已经把空素材目录等旧数据移走。
    for (const name of [
      'plein.db',
      'assets',
      'job-outputs',
      'plugins',
      'subtitle-recognition',
      'secret.json',
    ]) {
      if (existsSync(join(dataDir, name))) await rename(join(dataDir, name), join(old, name))
      if (pending.names.includes(name)) await rename(join(root, stage, name), join(dataDir, name))
    }
    expect(await applyPendingRestore(dataDir, () => {})).toBe(true)
    expect(existsSync(join(dataDir, 'models.json'))).toBe(false)
    expect(existsSync(join(old, 'models.json'))).toBe(true)
  })

  it('恢复成功后 replaced 只保留最近 2 份', async () => {
    const f = await bootServer()
    const service = f.server.maintenance!
    const backup = await service.backup()
    const replacedRoot = join(f.dataDir, 'maintenance', 'replaced')
    for (const stamp of ['100', '200', '300'])
      await mkdir(join(replacedRoot, stamp), { recursive: true })
    const scheduled = await service.scheduleRestore(backup.id)
    await f.close()
    expect(await applyPendingRestore(f.dataDir, () => {})).toBe(true)
    const left = (await readdir(replacedRoot)).sort()
    expect(left).toEqual(['300', String(scheduled.requestedAt)].sort())
  })
})
