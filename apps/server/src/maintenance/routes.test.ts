import { symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { Hono } from 'hono'
import { describe, expect, it } from 'vite-plus/test'
import type { AuthEnv } from '../auth'
import { bootServer, request } from '../testing'
import { maintenanceRoutes } from './routes'

describe('维护接口与关闭生命周期', () => {
  it('空数据库也能生成并恢复完整备份；关闭等待正在进行的备份后再关闭SQLite', async () => {
    const f = await bootServer()
    const pending = f.server.maintenance!.backup()
    const closing = f.close()
    const backup = await pending
    await closing
    expect(existsSync(backup.path)).toBe(true)
    expect(f.server.db.$client.open).toBe(false)
  })

  it('空库备份/恢复副本的HTTP入口可用，非法设置和过期token有明确错误', async () => {
    const f = await bootServer()
    const response = await request(f.server, '/api/maintenance/backups', { method: 'POST' })
    expect(response.status).toBe(201)
    const backup = (await response.json()) as { id: string }
    const restored = await request(f.server, `/api/maintenance/backups/${backup.id}/restore-copy`, {
      method: 'POST',
    })
    expect(restored.status).toBe(201)
    expect(((await restored.json()) as { restartRequired: boolean }).restartRequired).toBe(true)
    expect(
      (
        await request(f.server, '/api/maintenance/settings', {
          method: 'PUT',
          body: '{"intervalHours":0}',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(f.server, '/api/maintenance/cleanup', {
          method: 'POST',
          body: '{"token":"00000000-0000-4000-8000-000000000000"}',
        })
      ).status,
    ).toBe(409)
  })

  it('清理接口只接受具体备份编号和已预检的符号链接', async () => {
    const f = await bootServer()
    const call = (path: string, body: unknown) =>
      request(f.server, '/api/maintenance/' + path, {
        method: path === 'backups' ? 'DELETE' : 'POST',
        body: JSON.stringify(body),
      })
    const backup = await f.server.maintenance!.backup()
    for (const ids of [[], ['../backups'], [backup.id, 'all']]) {
      expect((await call('backups', { ids })).status).toBe(400)
    }
    expect((await call('backups', { ids: [backup.id] })).status).toBe(200)
    expect(existsSync(backup.path)).toBe(false)
    await symlink('missing', join(f.dataDir, 'link'))
    expect((await call('symlinks/cleanup', { paths: ['link'] })).status).toBe(400)
    const preview = await call('symlinks/preview', { paths: ['link'] })
    const { token } = (await preview.json()) as { token: string }
    expect((await call('symlinks/cleanup', { token })).status).toBe(200)
    expect((await call('symlinks/cleanup', { token })).status).toBe(409)
    expect((await f.server.maintenance!.status()).skippedSymlinks).toEqual([])
  })

  it('登录部署与非owner不暴露整库备份、空间和本机路径', async () => {
    const f = await bootServer({ config: { auth: 'password' } })
    expect(f.server.maintenance).toBeNull()
    const app = new Hono<AuthEnv>()
    app.use('*', async (c, next) => {
      c.set('principal', { id: 'viewer', role: 'viewer' })
      await next()
    })
    app.route('/', maintenanceRoutes(null))
    expect((await app.request('/api/maintenance/status')).status).toBe(403)
    const local = await bootServer()
    const viewer = new Hono<AuthEnv>()
    viewer.use('*', async (c, next) => {
      c.set('principal', { id: 'viewer', role: 'viewer' })
      await next()
    })
    viewer.route('/', maintenanceRoutes(local.server.maintenance))
    expect((await viewer.request('/api/maintenance/status')).status).toBe(403)
    expect((await viewer.request('/api/maintenance/backups', { method: 'POST' })).status).toBe(403)
    expect((await viewer.request('/api/maintenance/backups', { method: 'DELETE' })).status).toBe(
      403,
    )
    expect(
      (await viewer.request('/api/maintenance/symlinks/cleanup', { method: 'POST' })).status,
    ).toBe(403)
    expect(
      (await viewer.request('/api/maintenance/symlinks/assets/id', { method: 'PUT' })).status,
    ).toBe(403)
  })
})

it('设置保存完成后的响应报告空闲状态', async () => {
  const f = await bootServer()
  const settings = {
    autoBackup: false,
    intervalHours: 12,
    keepBackups: 4,
    unusedDays: 20,
    trashDays: 10,
  }
  const response = await request(f.server, '/api/maintenance/settings', {
    method: 'PUT',
    body: JSON.stringify(settings),
  })
  expect(response.status).toBe(200)
  const status = (await response.json()) as { settings: typeof settings; running: string | null }
  expect(status.settings).toEqual(settings)
  expect(status.running).toBeNull()
})
