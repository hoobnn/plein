import { CapabilityError } from '@plein/capabilities'
import {
  CapabilityCall,
  type CapabilityCallResult,
  type PluginCapabilityInfo,
} from '@plein/protocol'
import { Hono } from 'hono'
import { parseJsonBody } from '../http/validation'
import type { AuthEnv } from '../auth'
import { newId } from '../ids'
import type { AssetStore } from '../assets/store'
import type { LibraryStore } from '../library/store'
import type { PluginHost } from '../plugins/host'
import type { NodeRuns } from '../runs/runs'
import { ownsCanvas } from '../storage/canvases'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { AgentChanges, CapabilityCalls } from './changes'
import { toToolResult } from './mcp'
import { capabilitiesOf, serverContext } from './tools'
import { capabilityToolName } from '@plein/plugin-sdk'

interface Deps {
  db: DB
  rooms: Rooms
  runs: NodeRuns
  host: PluginHost
  assets: AssetStore
  library: LibraryStore
}

/**
 * 服务端能力的 HTTP 入口（⌘K 调插件能力）：
 * 每次调用单独记一份改动，返回撤销号，一段时间内能整次撤销（和智能体“撤销这一轮”同一套机制）。
 */
export function capabilityRoutes(deps: Deps) {
  const calls = new CapabilityCalls()
  const routes = new Hono<AuthEnv>()
    .get('/api/capabilities', (c) => {
      const list: PluginCapabilityInfo[] = [...deps.host.registry.capabilities.values()].map(
        ({ def, plugin }) => ({
          name: capabilityToolName(def.id),
          title: def.title,
          description: def.description,
          effect: def.effect,
          ...(def.palette ? { palette: def.palette } : {}),
          plugin: deps.host.pluginManifest(plugin).name,
        }),
      )
      return c.json(list)
    })
    .use('/api/canvases/:canvas/capabilities/:name', async (c, next) =>
      calls.closed
        ? c.json({ error: 'unavailable', message: '服务正在关闭' }, 503)
        : calls.track(next()),
    )
    .post('/api/canvases/:canvas/capabilities/:name', async (c) => {
      const { canvas, name } = c.req.param()
      const p = c.var.principal
      if (p.role === 'viewer')
        return c.json({ error: 'forbidden', message: '只读成员不能操作' }, 403)
      if (!ownsCanvas(deps.db, p.id, canvas))
        return c.json({ error: 'not_found', message: '画布不存在' }, 404)
      const body = await parseJsonBody(c.req, CapabilityCall, 'invalid-json')
      if (!body.success) return c.json({ error: 'invalid', message: body.error.message }, 400)
      const registry = capabilitiesOf(deps.host)
      // 只开放插件能力：自带能力在浏览器里直接跑
      if (registry.get(name)?.group !== 'plugin')
        return c.json({ error: 'not_found', message: `没有能力 ${name}` }, 404)

      const id = newId('cap')
      const changes = new AgentChanges(id, canvas, p.id, deps.rooms, deps.runs)
      changes.begin(id)
      const ctx = serverContext({
        canvasId: canvas,
        ownerId: p.id,
        rooms: deps.rooms,
        runs: deps.runs,
        host: deps.host,
        assets: deps.assets,
        library: deps.library,
        origin: changes.origin,
        selection: body.data.selection,
        onRun: (nodeId, runId) => changes.recordRun(nodeId, runId),
        onGroup: (groupId) => changes.recordGroup(groupId),
      })
      let text: string
      try {
        const out = await registry.invoke(name, ctx, body.data.input)
        const result = toToolResult(out, Infinity)
        text =
          typeof result === 'string'
            ? result
            : result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      } catch (err) {
        try {
          changes.end()
          changes.undoTurn(id)
        } finally {
          changes.release()
        }
        if (err instanceof CapabilityError)
          return c.json({ error: 'failed', message: err.message }, 422)
        throw err
      }
      changes.end()
      if (!calls.retain(deps.rooms, id, p.id, changes))
        return c.json({ result: text } satisfies CapabilityCallResult)
      return c.json({ result: text, undo: id } satisfies CapabilityCallResult)
    })
    .post('/api/capability-calls/:id/undo', (c) => {
      const id = c.req.param('id')
      const ok = calls.undo(id, c.var.principal.id)
      if (ok === undefined)
        return c.json({ error: 'not_found', message: '这次操作已经不能撤销了' }, 404)
      if (!ok)
        return c.json({ error: 'conflict', message: '之后又有改动，不能单独撤销这一次' }, 409)
      return c.body(null, 204)
    })
  return { routes, close: () => calls.close() }
}
