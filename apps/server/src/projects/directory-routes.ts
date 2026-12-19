import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { SetProjectDirectory } from '@plein/protocol'
import { Hono } from 'hono'
import type { AuthEnv } from '../auth'
import { localDirectory, type LocalAccess } from '../files/local-path'
import { parseJsonBody } from '../http/validation'
import type { ProjectDirectories } from './directory'

export function directoryRoutes(
  service: ProjectDirectories,
  access: LocalAccess,
  desktopToken?: string,
) {
  const app = new Hono<AuthEnv>()
  const route = '/api/projects/:id/directory'
  app.use('/api/projects/:id/directory/*', async (c, next) => {
    if (c.var.principal.role !== 'owner')
      return c.json({ error: 'forbidden', message: '只有所有者可以设置项目目录' }, 403)
    if (!service.has(c.var.principal.id, c.req.param('id')))
      return c.json({ error: 'not_found', message: '项目不存在' }, 404)
    await next()
  })
  app.onError((error, c) => c.json({ error: 'directory', message: error.message }, 409))
  app.get(route, (c) => c.json(service.status(c.req.param('id'))))
  app.put(route, async (c) => {
    // 桌面端仅主进程持有令牌，渲染进程不能绕过系统选择器指定任意磁盘位置。
    if (desktopToken && c.req.header('X-Plein-Directory') !== desktopToken)
      return c.json({ error: 'forbidden', message: '请通过系统对话框选择项目目录' }, 403)
    const body = await parseJsonBody(c.req, SetProjectDirectory)
    if (!body.success || (desktopToken && !isAbsolute(body.data.path)))
      return c.json({ error: 'invalid', message: '请指定已有目录的完整路径' }, 400)
    const path = desktopToken
      ? await realpath(body.data.path)
      : await localDirectory(access, body.data.path)
    return c.json(await service.set(c.var.principal.id, c.req.param('id'), path))
  })
  app.delete(route, (c) => c.json(service.remove(c.req.param('id'))))
  app.post('/api/projects/:id/directory/sync', async (c) =>
    c.json(await service.sync(c.var.principal.id, c.req.param('id'))),
  )
  return app
}
