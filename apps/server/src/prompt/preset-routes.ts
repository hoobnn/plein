import { API, PresetChange, type PresetChangeResult } from '@plein/protocol'
import { Hono } from 'hono'
import type { AuthEnv } from '../auth'
import { parseJsonBody, validationMessage } from '../http/validation'
import type { PluginHost } from '../plugins/host'
import type { DB } from '../storage/db'
import { changePreset, PresetError } from './preset-store'

/** 读取随 /api/catalog 完成。写入时只接收可编辑字段，返回同一账号的最新目录。 */
export function presetRoutes(db: DB, host: PluginHost) {
  return new Hono<AuthEnv>().post(API.presets, async (c) => {
    const { id: ownerId, role } = c.var.principal
    if (role === 'viewer')
      return c.json({ error: 'forbidden', message: '只读成员不能修改创作预设' }, 403)
    const parsed = await parseJsonBody(c.req, PresetChange)
    if (!parsed.success)
      return c.json({ error: 'invalid', message: validationMessage(parsed.error) }, 400)
    try {
      const id = changePreset(db, ownerId, parsed.data)
      return c.json({ id, ...host.promptCatalog(ownerId) } satisfies PresetChangeResult)
    } catch (e) {
      if (!(e instanceof PresetError)) throw e
      return c.json(
        { error: e.code, message: e.message },
        e.code === 'conflict' ? 409 : e.code === 'not_found' ? 404 : 400,
      )
    }
  })
}
