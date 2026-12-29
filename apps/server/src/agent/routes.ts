import type { ExternalMcp } from '../mcp/external'
import {
  CreateAgentSession,
  DecideAgentApproval,
  ReviseEditPlan,
  SendAgentMessage,
  AgentKind,
  UpdateAgentSession,
  ToggleAgentSkill,
} from '@plein/protocol'
import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { parseJsonBody } from '../http/validation'
import type { AuthEnv } from '../auth'
import { ownsCanvas } from '../storage/canvases'
import { NodeRunError } from '../plugins/provider-protocol'
import type { DB } from '../storage/db'
import { progressTokenOf, type RequestContext } from './mcp'
import { cliDetails, isCliKind, updateCli } from './cli'
import { AgentError, type AgentSessions } from './sessions'
import { SessionStream } from './session-stream'

const STATUS: Record<AgentError['code'], 400 | 403 | 404 | 409 | 503> = {
  not_found: 404,
  busy: 409,
  disabled: 403,
  not_installed: 400,
  not_ready: 503,
  not_undoable: 409,
  invalid_input: 400,
}

/** 浏览器文档还没同步：明确拒绝，不要让它当成普通参数错误 */
function syncError(c: Context<AuthEnv>, err: NodeRunError) {
  return c.json(
    { error: err.code, message: err.message },
    err.code === 'sync_pending' || err.code === 'sync_invalid' ? 409 : 400,
  )
}

/** 智能体会话接口（需登录态，走 /api 鉴权） */
export function agentRoutes(
  db: DB,
  agents: AgentSessions,
  /** 浏览器把本机文档同步凭据带上来时，服务端必须已经收到那一版才继续 */
  assertSynced?: (canvasId: string, credential?: string) => void,
) {
  const checkSynced = (id: string, owner: string, credential?: string) => {
    if (!credential || !assertSynced) return
    const session = agents.get(id, owner)
    if (session) assertSynced(session.canvasId, credential)
  }
  const notFound = { error: 'not_found', message: '会话不存在' }
  const forbidden = { error: 'forbidden', message: '只读成员不能使用智能体' }
  const disabled = { error: 'disabled', message: '本机 AI 只在本机模式可用' }

  return (
    new Hono<AuthEnv>()
      .get('/api/agent', async (c) => c.json(await agents.status(c.req.query('refresh') === '1')))
      .get('/api/agent/models/:agent', async (c) => {
        const agent = AgentKind.safeParse(c.req.param('agent'))
        if (!agent.success) return c.json({ error: 'not_found', message: '没有这个智能体' }, 404)
        try {
          return c.json(await agents.models(agent.data, c.req.query('refresh') === '1'))
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .get('/api/agent/skills/:agent', async (c) => {
        const agent = AgentKind.safeParse(c.req.param('agent'))
        if (!agent.success) return c.json({ error: 'not_found', message: '没有这个智能体' }, 404)
        return c.json(
          await agents.skills(c.var.principal.id, agent.data, c.req.query('refresh') === '1'),
        )
      })
      .get('/api/agent/skills/:agent/:id', async (c) => {
        const agent = AgentKind.safeParse(c.req.param('agent'))
        if (!agent.success) return c.json({ error: 'not_found', message: '没有这个智能体' }, 404)
        try {
          return c.json(await agents.skill(c.var.principal.id, agent.data, c.req.param('id')))
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .patch('/api/agent/skills/:agent/:id', async (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        const agent = AgentKind.safeParse(c.req.param('agent'))
        if (!agent.success) return c.json({ error: 'not_found', message: '没有这个智能体' }, 404)
        const body = await parseJsonBody(c.req, ToggleAgentSkill)
        if (!body.success) return c.json({ error: 'invalid_input', message: '参数不对' }, 400)
        try {
          return c.json(
            await agents.toggleSkill(p.id, agent.data, c.req.param('id'), body.data.enabled),
          )
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      // 本机 CLI 的版本和更新：只在本机免登录模式开放（更新等于在这台电脑上执行命令）
      .get('/api/agent/clis', async (c) => {
        if (!agents.localEnabled) return c.json(disabled, 403)
        return c.json(await cliDetails(c.req.query('refresh') === '1'))
      })
      .post('/api/agent/clis/:id/update', async (c) => {
        if (!agents.localEnabled) return c.json(disabled, 403)
        if (c.var.principal.role === 'viewer') return c.json(forbidden, 403)
        const id = c.req.param('id')
        if (!isCliKind(id)) return c.json({ error: 'not_found', message: '没有这个 CLI' }, 404)
        return c.json(await updateCli(id))
      })
      .get('/api/canvases/:canvas/agent/sessions', (c) => {
        const canvas = c.req.param('canvas')
        if (!ownsCanvas(db, c.var.principal.id, canvas)) return c.json(notFound, 404)
        return c.json(agents.list(canvas, c.var.principal.id))
      })
      .post('/api/canvases/:canvas/agent/sessions', async (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        const canvas = c.req.param('canvas')
        if (!ownsCanvas(db, p.id, canvas)) return c.json(notFound, 404)
        const body = await parseJsonBody(c.req, CreateAgentSession)
        if (!body.success) return c.json({ error: 'invalid_input', message: '参数不对' }, 400)
        try {
          await agents.validateSettings(body.data.agent, body.data.settings ?? {})
          return c.json(agents.create(canvas, p.id, body.data.agent, body.data.settings), 201)
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .get('/api/agent/sessions/:id', (c) => {
        const s = agents.get(c.req.param('id'), c.var.principal.id)
        return s ? c.json(s) : c.json(notFound, 404)
      })
      .patch('/api/agent/sessions/:id', async (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        const body = await parseJsonBody(c.req, UpdateAgentSession)
        if (!body.success) return c.json({ error: 'invalid_input', message: '参数不对' }, 400)
        try {
          return c.json(await agents.update(c.req.param('id'), p.id, body.data))
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .post('/api/agent/sessions/:id/context/reset', (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        try {
          return c.json(agents.resetContext(c.req.param('id'), p.id))
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .delete('/api/agent/sessions/:id', (c) =>
        agents.delete(c.req.param('id'), c.var.principal.id)
          ? c.body(null, 204)
          : c.json(notFound, 404),
      )
      .post('/api/agent/sessions/:id/messages', async (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        const body = await parseJsonBody(c.req, SendAgentMessage)
        if (!body.success) return c.json({ error: 'invalid_input', message: '消息不能为空' }, 400)
        try {
          checkSynced(c.req.param('id'), p.id, body.data.expectSnapshot)
          await agents.send(
            c.req.param('id'),
            p.id,
            body.data.text,
            body.data.selection,
            body.data.approval,
            body.data.plan,
            body.data.access,
            body.data.skill,
          )
          return c.body(null, 202)
        } catch (err) {
          if (err instanceof NodeRunError) return syncError(c, err)
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .post('/api/agent/sessions/:id/stop', (c) => {
        const id = c.req.param('id')
        if (!agents.get(id, c.var.principal.id)) return c.json(notFound, 404)
        agents.stop(id)
        return c.body(null, 204)
      })
      .post('/api/agent/sessions/:id/approvals/:approval', async (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        const body = await parseJsonBody(c.req, DecideAgentApproval)
        if (!body.success) return c.json({ error: 'invalid_input', message: '参数不对' }, 400)
        try {
          const { allow, scope, only, skip } = body.data
          // 拒绝、停止不受同步状态影响；只有会真的开始执行时才要求服务端收到本机文档
          if (allow) checkSynced(c.req.param('id'), p.id, body.data.expectSnapshot)
          agents.decide(
            c.req.param('id'),
            p.id,
            c.req.param('approval'),
            allow,
            scope ? { scope, ...(only ? { only } : {}), ...(skip ? { skip } : {}) } : undefined,
          )
          return c.body(null, 204)
        } catch (err) {
          if (err instanceof NodeRunError) return syncError(c, err)
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      // 逐项编辑修改方案：改了某个字段或去掉某项改动后重新检查，返回新方案
      .post('/api/agent/sessions/:id/approvals/:approval/plan', async (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        const body = await parseJsonBody(c.req, ReviseEditPlan)
        if (!body.success) return c.json({ error: 'invalid_input', message: '参数不对' }, 400)
        try {
          const plan = await agents.revisePlan(
            c.req.param('id'),
            p.id,
            c.req.param('approval'),
            body.data.edits,
          )
          return c.json(plan)
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .post('/api/agent/sessions/:id/turns/:turn/undo', (c) => {
        const p = c.var.principal
        if (p.role === 'viewer') return c.json(forbidden, 403)
        try {
          agents.undoTurn(c.req.param('id'), p.id, c.req.param('turn'))
          return c.body(null, 204)
        } catch (err) {
          if (!(err instanceof AgentError)) throw err
          return c.json({ error: err.code, message: err.message }, STATUS[err.code])
        }
      })
      .get('/api/agent/sessions/:id/events', (c) => {
        const id = c.req.param('id')
        const session = agents.get(id, c.var.principal.id)
        if (!session) return c.json(notFound, 404)
        return streamSSE(c, async (stream) => {
          const feed = new SessionStream(c.req.query('text') === 'delta', () =>
            agents.get(id, c.var.principal.id),
          )
          const unsubscribe = agents.subscribe(
            id,
            (event, streaming) => feed.push(event, streaming),
            () => feed.close(),
          )
          const close = () => {
            feed.close()
            unsubscribe()
          }
          stream.onAbort(close)
          try {
            await stream.writeSSE({ data: JSON.stringify({ type: 'session', session }) })
            while (!stream.aborted) {
              const event = await feed.next()
              if (!event || stream.aborted) break
              if (event === 'ping') await stream.write(': ping\n\n')
              else {
                await stream.writeSSE({ data: JSON.stringify(event) })
                if (event.type === 'deleted') break
              }
            }
          } finally {
            close()
          }
        })
      })
  )
}

/**
 * 客户端带了 progressToken、也接受 text/event-stream 时，工具调用的响应改成 SSE：
 * 先推 notifications/progress，最后推 JSON-RPC 响应。其余情况返回 null，走普通 JSON 响应。
 */
function streamFor(accept: string | undefined, body: unknown) {
  if (!accept?.includes('text/event-stream')) return null
  const req = body as { method?: unknown } | null
  if (Array.isArray(body) || req?.method !== 'tools/call' || progressTokenOf(req) === undefined)
    return null
  return (run: (notify: NonNullable<RequestContext['notify']>) => Promise<unknown>) => {
    const enc = new TextEncoder()
    return new Response(
      new ReadableStream({
        async start(ctrl) {
          const send = (m: unknown) =>
            ctrl.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(m)}\n\n`))
          try {
            const out = await run(send)
            if (out) send(out)
          } finally {
            ctrl.close()
          }
        },
      }),
      { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } },
    )
  }
}

/**
 * 智能体调用画布工具的 MCP 入口。CLI 不带浏览器 Cookie，
 * 用会话令牌（Authorization: Bearer）鉴权，令牌只在服务端内存里、随会话生成。
 */
export function agentMcpRoute(
  agents: AgentSessions,
  external?: ExternalMcp | null,
  tickets?: { noteOrigin(origin: string): void },
) {
  return (
    new Hono()
      .post('/mcp', async (c) => {
        const token = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim()
        const body = await c.req.json().catch(() => undefined)
        if (!token) return c.json({ error: 'unauthorized' }, 401)
        if (body === undefined) {
          return c.json(
            { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
            400,
          )
        }
        // 长期令牌给外部应用（Claude Desktop、Cursor…），其余是会话令牌
        const grant = external?.authenticate(token)
        // 记下外部应用访问 Plein 用的地址，上传 / 下载票据据此拼出绝对 URL
        if (external && grant) tickets?.noteOrigin(new URL(c.req.url).origin)
        if (external && grant) {
          const stream = streamFor(c.req.header('accept'), body)
          if (stream) return stream((notify) => external.handle(body, grant, { notify }))
        }
        const out =
          external && grant
            ? await external.handle(body, grant)
            : await agents.handleMcp(token, body)
        if (out === undefined) return c.json({ error: 'unauthorized' }, 401)
        return out === null ? c.body(null, 202) : c.json(out)
      })
      // 无状态服务：不提供服务端推送流，也没有会话可删
      .on(['GET', 'DELETE'], '/mcp', (c) => c.body(null, 405))
  )
}
