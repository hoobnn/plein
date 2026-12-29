import type { AgentEvent, AgentSession } from '@plein/protocol'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { bootServer, createCanvas, request, until } from '../testing'
import { pushLive } from './session-events'
import { SessionStream } from './session-stream'
import type { Live } from './session-types'

const item = (text: string) => ({ id: 'text', type: 'text' as const, text, at: 1 })
const frame = (text: string): AgentEvent => ({ type: 'item', item: item(text) })
afterEach(() => vi.useRealTimers())

describe('SSE 文字传输与背压', () => {
  it.each([1, 8, 64])('每片 %i 字时传输正文总量至多两倍，最终条目为完整快照', async (size) => {
    vi.useFakeTimers()
    const feed = new SessionStream(true, () => null)
    const all = '文'.repeat(1024)
    let received = '',
      bytes = 0
    for (let i = size; i <= all.length; i += size) {
      feed.push(frame(all.slice(0, i)), true)
      vi.advanceTimersByTime(50)
      const event = await feed.next()
      if (i === size) {
        expect(event).toEqual(frame(all.slice(0, size)))
        received = all.slice(0, size)
        bytes += Buffer.byteLength(received)
      } else {
        if (!event || event === 'ping' || event.type !== 'text_delta') throw new Error('缺少增量')
        expect(event.offset).toBe(received.length)
        received += event.text
        bytes += Buffer.byteLength(event.text)
      }
    }
    expect(received).toBe(all)
    feed.push(frame(all))
    expect(await feed.next()).toEqual(frame(all))
    expect(bytes + Buffer.byteLength(all)).toBe(2 * Buffer.byteLength(all))
    feed.close()
  })

  it('连续小片合并，模型重试替换文字，最终快照无需等待，旧订阅只收整段', async () => {
    vi.useFakeTimers()
    for (const deltas of [true, false]) {
      const feed = new SessionStream(deltas, () => null)
      feed.push(frame('a'), true)
      expect(await feed.next()).toEqual(frame('a'))
      feed.push(frame('ab'), true)
      const waiting = feed.next()
      for (let i = 2; i <= 1000; i++) feed.push(frame('a' + 'b'.repeat(i)), true)
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(50)
      expect(await waiting).toEqual(
        deltas
          ? { type: 'text_delta', id: 'text', offset: 1, text: 'b'.repeat(1000), at: 1 }
          : frame('a' + 'b'.repeat(1000)),
      )
      feed.push(frame('重新'), true)
      vi.advanceTimersByTime(50)
      expect(await feed.next()).toEqual(frame('重新'))
      feed.push(frame('重新回'), true)
      const pending = feed.next()
      feed.push(frame('重新回复'))
      expect(await pending).toEqual(frame('重新回复'))
      expect(vi.getTimerCount()).toBe(0)
      feed.close()
    }
  })

  it('中断时没有结束回调也会在空闲状态前补发全文', async () => {
    const feed = new SessionStream(true, () => null)
    feed.push(frame('甲'), true)
    expect(await feed.next()).toEqual(frame('甲'))
    feed.push(frame('甲乙'), true)
    feed.push({ type: 'status', status: 'idle' })
    expect(await feed.next()).toMatchObject({ type: 'text_delta', offset: 1, text: '乙' })
    expect(await feed.next()).toEqual(frame('甲乙'))
    expect(await feed.next()).toEqual({ type: 'status', status: 'idle' })
    feed.close()
  })

  it('积压超限时仅在写出前重取一次状态，画布动作按序到达', async () => {
    const session = { id: 's', items: [item('最终')] } as AgentSession
    const snapshot = vi.fn(() => session)
    const feed = new SessionStream(true, snapshot)
    const select: AgentEvent = { type: 'ui', action: 'select', ids: ['n'] }
    const touch: AgentEvent = { type: 'touch', ids: ['n'] }
    feed.push(select)
    for (let i = 0; i < 5000; i++) feed.push(frame('内容' + i))
    feed.push(touch)
    expect(snapshot).not.toHaveBeenCalled()
    expect((feed as unknown as { queue: unknown[] }).queue).toHaveLength(2)
    expect(await feed.next()).toEqual({ type: 'session', session })
    expect(await feed.next()).toEqual(select)
    expect(await feed.next()).toEqual(touch)
    expect(snapshot).toHaveBeenCalledTimes(1)
    feed.close()
  })

  it('每个事件撤掉上次保活等待，空闲满 25 秒只收到一个心跳，断线取消定时器', async () => {
    vi.useFakeTimers()
    const feed = new SessionStream(true, () => null)
    for (let i = 0; i < 130; i++) {
      const reading = feed.next()
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(1000)
      feed.push(frame(String(i)))
      expect(await reading).toEqual(frame(String(i)))
      expect(vi.getTimerCount()).toBe(0)
    }
    const ping = feed.next()
    vi.advanceTimersByTime(24999)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(1)
    expect(await ping).toBe('ping')
    expect(vi.getTimerCount()).toBe(0)
    const waiting = feed.next()
    feed.close()
    expect(await waiting).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })
})

async function setup() {
  const { server } = await bootServer()
  const canvas = await createCanvas(server)
  const { agents } = server
  const { id } = agents.create(canvas.id, 'local', 'builtin')
  const live = (agents as unknown as { live: Map<string, Live> }).live.get(id)!
  const path = `/api/agent/sessions/${id}`
  const subscribe = async (query = '') => {
    const res = await request(server, path + '/events' + query)
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    return {
      async next() {
        const { value, done } = await reader.read()
        if (done) return null
        const data = new TextDecoder().decode(value).trim()
        return JSON.parse(data.slice('data: '.length)) as AgentEvent
      },
      cancel: () => reader.cancel(),
    }
  }
  return { server, agents, id, canvas, live, path, subscribe }
}

describe('会话订阅的生命周期', () => {
  it('新版 SSE 可接收增量，旧版保留全文，断开后重订阅返回最新全文', async () => {
    const { live, subscribe } = await setup()
    const client = await subscribe('?text=delta')
    const legacy = await subscribe()
    for (const reader of [client, legacy])
      expect(await reader.next()).toMatchObject({ type: 'session' })
    pushLive(live, item('第一'))
    for (const reader of [client, legacy]) expect(await reader.next()).toEqual(frame('第一'))
    pushLive(live, item('第一段'))
    expect(await client.next()).toMatchObject({ type: 'text_delta', offset: 2, text: '段' })
    expect(await legacy.next()).toEqual(frame('第一段'))
    await client.cancel()
    const fresh = await subscribe('?text=delta')
    expect(await fresh.next()).toMatchObject({
      type: 'session',
      session: { items: [item('第一段')] },
    })
    await fresh.cancel()
    await legacy.cancel()
    expect(live.listeners.size).toBe(0)
  })

  it('服务关闭时退出仍在等待的连接，不误报删除', async () => {
    const { agents, live, subscribe } = await setup()
    const reader = await subscribe('?text=delta')
    expect(await reader.next()).toMatchObject({ type: 'session' })
    agents.close()
    expect(await reader.next()).toBeNull()
    expect(live.listeners.size).toBe(0)
    expect(live.onShutdown.size).toBe(0)
    expect(live.releaseTimer).toBeNull()
  })

  it.each(['session', 'canvas'])('删除 %s 后两个连接均收到终止事件并退出', async (target) => {
    const { server, agents, id, canvas, live, path, subscribe } = await setup()
    const a = await subscribe()
    const b = await subscribe('?text=delta')
    for (const reader of [a, b]) expect(await reader.next()).toMatchObject({ type: 'session' })
    expect(live.listeners.size).toBe(2)
    const res = await request(server, target === 'session' ? path : '/api/canvases/' + canvas.id, {
      method: 'DELETE',
    })
    expect(res.status).toBe(204)
    for (const reader of [a, b]) {
      expect(await reader.next()).toEqual({ type: 'deleted', id })
      expect(await reader.next()).toBeNull()
    }
    expect(live.listeners.size).toBe(0)
    expect(agents.get(id, 'local')).toBeNull()
    expect((await request(server, path + '/events')).status).toBe(404)
  })

  it('画布被删时有待确认的调用也能终止，不再补写已级联删除的条目', async () => {
    const { server, agents, id, canvas, live } = await setup()
    await agents.send(id, 'local', '画一张雨夜天台', undefined, 'always')
    await until(() =>
      live.items.find((item) => item.type === 'approval' && item.status === 'pending'),
    )
    const turn = live.active!
    const res = await request(server, '/api/canvases/' + canvas.id, { method: 'DELETE' })
    expect(res.status).toBe(204)
    expect(turn.abort.signal.aborted).toBe(true)
    expect(live.active).toBeNull()
    expect(agents.get(id, 'local')).toBeNull()
  })
})
