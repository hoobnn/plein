import {
  DeleteBackups,
  InspectSymlinks,
  MaintenanceSettings,
  MaintenanceToken,
} from '@plein/protocol'
import { Hono } from 'hono'
import type { AuthEnv } from '../auth'
import { parseJsonBody, validationMessage } from '../http/validation'
import { MaintenanceError, type MaintenanceService } from './service'

/** 维护可以看到整库和本机路径，登录模式下不开放；须放在常规鉴权和跨站防护之后。 */
export function maintenanceRoutes(service: MaintenanceService | null) {
  const app = new Hono<AuthEnv>()
  app.use('/api/maintenance/*', async (c, next) => {
    if (!service) return c.json({ error: 'disabled', message: '本地数据维护只在本机模式可用' }, 403)
    if (c.var.principal.role !== 'owner')
      return c.json({ error: 'forbidden', message: '只有所有者可以维护本机数据' }, 403)
    await next()
  })
  if (!service) return app
  app.onError((error, c) => {
    if (error instanceof MaintenanceError)
      return c.json(
        { error: error.code, message: error.message },
        error.code === 'not_found' ? 404 : error.code === 'invalid' ? 400 : 409,
      )
    // 本机维护需要可操作的失败原因；不返回堆栈或文件内容。
    return c.json({ error: 'maintenance_failed', message: (error as Error).message }, 500)
  })
  app.get('/api/maintenance/status', async (c) => c.json(await service.status()))
  app.get('/api/maintenance/space', async (c) => c.json(await service.space()))
  app.put('/api/maintenance/settings', async (c) => {
    const body = await parseJsonBody(c.req, MaintenanceSettings)
    if (!body.success)
      return c.json({ error: 'invalid', message: validationMessage(body.error) }, 400)
    return c.json(await service.settings(body.data))
  })
  app.post('/api/maintenance/backups', async (c) => c.json(await service.backup(), 201))
  app.delete('/api/maintenance/backups', async (c) => {
    const body = await parseJsonBody(c.req, DeleteBackups)
    if (!body.success) return c.json({ error: 'invalid', message: '请选择有效的备份' }, 400)
    return c.json(await service.deleteBackups(body.data.ids))
  })
  app.post('/api/maintenance/symlinks/preview', async (c) => {
    const body = await parseJsonBody(c.req, InspectSymlinks)
    if (!body.success) return c.json({ error: 'invalid', message: '请选择有效的符号链接' }, 400)
    return c.json(await service.previewSymlinks(body.data.paths))
  })
  app.post('/api/maintenance/symlinks/cleanup', async (c) => {
    const body = await parseJsonBody(c.req, MaintenanceToken)
    if (!body.success) return c.json({ error: 'invalid', message: '请先检查符号链接' }, 400)
    return c.json(await service.cleanupSymlinks(body.data.token))
  })
  app.put('/api/maintenance/symlinks/assets/:id', async (c) => {
    const body = c.req.raw.body
    if (!body) return c.json({ error: 'invalid', message: '请选择原文件' }, 400)
    return c.json(await service.replaceLinkedOriginal(c.req.param('id'), body))
  })
  app.post('/api/maintenance/backups/:id/restore-copy', async (c) =>
    c.json(await service.restoreCopy(c.req.param('id')), 201),
  )
  // 应用内恢复：先自动备份当前数据，下次启动时才替换；DELETE 取消
  app.post('/api/maintenance/backups/:id/restore', async (c) =>
    c.json(await service.scheduleRestore(c.req.param('id')), 201),
  )
  app.delete('/api/maintenance/restore', async (c) => {
    await service.cancelRestore()
    return c.body(null, 204)
  })
  app.post('/api/maintenance/cleanup/preview', async (c) => c.json(await service.preview()))
  app.post('/api/maintenance/cleanup', async (c) => {
    const body = await parseJsonBody(c.req, MaintenanceToken)
    if (!body.success)
      return c.json({ error: 'invalid', message: validationMessage(body.error) }, 400)
    return c.json(await service.cleanup(body.data.token))
  })
  app.post('/api/maintenance/trash/:id/restore', async (c) =>
    c.json(await service.restoreTrash(c.req.param('id'))),
  )
  return app
}
