import { setImmediate } from 'node:timers/promises'
import type { CapabilityCallResult, ExternalMcpToken } from '@plein/protocol'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { Server } from '../app'
import { bootServer, createCanvas, request, until } from '../testing'
import { CALL_UNDO_TTL_MS } from './changes'
import type { ToolResult } from './mcp'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// 直接调用临时服务的 Hono 路由，无监听端口或外部服务。
async function invoke(server: Server, token: string, name: string, args: Record<string, unknown>) {
  const response = await request(server, '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { result: ToolResult }).result
}

async function fixture(server: Server) {
  const { id, doc } = await createCanvas(server)
  doc.destroy()
  const room = server.rooms.get(id)
  const response = await request(server, '/api/mcp/external', { method: 'POST', body: '{}' })
  const { token } = (await response.json()) as ExternalMcpToken
  const result = await invoke(server, token, 'create_element', {
    canvas_id: id,
    kind: 'markdown',
    text: '原稿',
  })
  const undo = result.structuredContent?.undo_token
  expect(undo).toBeTruthy()
  const text = result.content.find((block) => block.type === 'text')!.text
  const note = (JSON.parse(text) as { id: string }).id
  const sticky = async () => {
    const res = await request(server, '/api/canvases/' + id + '/capabilities/plein__mock_sticky', {
      method: 'POST',
      body: JSON.stringify({ selection: [note], input: { text: '待配音' } }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as CapabilityCallResult
  }
  return { room, id, token, note, undo, sticky }
}

it('关服释放快捷操作与 MCP 的撤销租约和定时器，重启保留已写内容和访问令牌', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { server, dataDir } = await bootServer()
  const { room, id, token, note, sticky } = await fixture(server)
  expect((await sticky()).undo).toBeTruthy()
  const def = server.plugins.registry.capabilities.get('plein/mock-sticky')!.def
  vi.spyOn(def, 'run').mockResolvedValueOnce('超长回执'.repeat(4000))
  const receipt = await invoke(server, token, 'plein__mock_sticky', { canvas_id: id })
  expect(receipt.structuredContent).toMatchObject({
    result_omitted: true,
    recovery: { uri: expect.any(String) },
  })
  expect(room.idle).toBe(false)
  await Promise.all([server.close(), server.close()])
  expect(room.doc.isDestroyed).toBe(true)
  expect(room.idle).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
  const restarted = await bootServer({ dataDir })
  const result = await invoke(restarted.server, token, 'get_element', { canvas_id: id, id: note })
  expect(result.isError).not.toBe(true)
  expect(restarted.server.rooms.withDoc(id, (doc) => doc.size)).toBe(2)
})

it('删除画布只释放该画布的撤销记录，到期释放不会误删独立的房间租约', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { server } = await bootServer()
  const a = await fixture(server)
  const b = await fixture(server)
  expect((await a.sticky()).undo).toBeTruthy()
  server.rooms.drop(a.id)
  expect(a.room.idle).toBe(true)
  expect(b.room.idle).toBe(false)
  const tenant = server.rooms.acquire(b.id)
  const edit = await b.sticky()
  expect(edit.undo).toBeTruthy()
  const undone = await invoke(server, b.token, 'undo_call', { canvas_id: b.id, token: b.undo })
  expect(undone.isError).not.toBe(true)
  await vi.advanceTimersByTimeAsync(CALL_UNDO_TTL_MS)
  const expired = await request(server, '/api/capability-calls/' + edit.undo + '/undo', {
    method: 'POST',
  })
  expect(expired.status).toBe(404)
  expect(b.room.idle).toBe(false)
  tenant.release()
  expect(b.room.idle).toBe(true)
  await server.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('关服等待执行中的插件用完文档，迟到的结果不会重新挂载撤销记录', async () => {
  const { server } = await bootServer()
  const { room, sticky } = await fixture(server)
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  const def = server.plugins.registry.capabilities.get('plein/mock-sticky')!.def
  const run = def.run
  const spy = vi.spyOn(def, 'run').mockImplementationOnce(async (ctx, input) => {
    await gate
    return run(ctx, input)
  })
  const operation = sticky()
  await until(() => spy.mock.calls.length)
  const stopping = server.close()
  try {
    await setImmediate()
    expect(room.doc.isDestroyed).toBe(false)
    expect(room.idle).toBe(false)
  } finally {
    resume()
  }
  const result = await operation
  expect(result.undo).toBeUndefined()
  expect(JSON.parse(result.result).id).toBeTruthy()
  await stopping
  expect(room.idle).toBe(true)
  expect(room.doc.isDestroyed).toBe(true)
})

it('插件仍可在单次调用时限到达时收到超时信号', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { server } = await bootServer()
  const { id, token, room } = await fixture(server)
  const def = server.plugins.registry.capabilities.get('plein/mock-sticky')!.def
  const aborted = vi.fn()
  vi.spyOn(def, 'run').mockImplementationOnce(async ({ signal }) => {
    signal.addEventListener('abort', () => aborted(signal.reason), { once: true })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    signal.throwIfAborted()
  })
  const result = await invoke(server, token, 'plein__mock_sticky', { canvas_id: id })
  expect(aborted).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }))
  expect(result.isError).toBe(true)
  expect(room.idle).toBe(true)
  await server.close()
  expect(vi.getTimerCount()).toBe(0)
})
