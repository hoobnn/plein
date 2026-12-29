import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { ChatMessage } from '@plein/plugin-sdk'
import { agentSessions, agentTurns } from '../storage/schema'
import { bootServer, createCanvas, mockSettings, until } from '../testing'
import { SessionStore } from './session-store'
import { RELEASE_AFTER_MS, type Live, type SessionEnv } from './session-types'
import { cancelQueued, notice, push, pushLive } from './session-events'

async function setup() {
  const f = await bootServer()
  mockSettings(f.server, {})
  const { id: canvas } = await createCanvas(f.server)
  const { agents } = f.server
  const live = (agents as unknown as { live: Map<string, Live> }).live
  const create = () => agents.create(canvas, 'local', 'builtin', { compactAt: 0.8 }).id
  const get = (id: string) => agents.get(id, 'local')!
  const run = async (id: string) => {
    await agents.send(id, 'local', '画一张雨夜天台')
    await until(() => get(id).status === 'idle')
    expect(get(id).items).toContainEqual(
      expect.objectContaining({ type: 'changes', undoable: true }),
    )
  }
  return { ...f, canvas, agents, live, create, get, run }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('会话缓存与租约', () => {
  it('大量历史只能占用有限空闲缓存，运行中、订阅和配置验证中的会话保留', async () => {
    const { server, canvas, agents, live, create, get } = await setup()
    const pinned = create()
    const off = agents.subscribe(pinned, () => {})
    const running = create()
    await agents.send(running, 'local', '画一张雨夜天台', undefined, 'always')
    await until(() =>
      get(running).items.find((it) => it.type === 'approval' && it.status === 'pending'),
    )
    const updating = create()
    const update = agents.update(updating, 'local', { compactAt: 0.7 })
    const watched = [pinned, running, updating].map((id) => live.get(id)!)
    for (let i = 0; i < 50; i++) {
      const id = 's' + i
      server.db
        .insert(agentSessions)
        .values({
          id,
          canvas_id: canvas,
          owner_id: 'local',
          title: id,
          agent: 'builtin',
          created_at: i,
          updated_at: i,
          items: JSON.stringify([{ id: 't', type: 'text', at: 1, text: 'x'.repeat(64 * 1024) }]),
        })
        .run()
      expect(get(id).items).toHaveLength(1)
    }
    expect(live.size).toBeLessThanOrEqual(16 + watched.length)
    expect(live.has('s0')).toBe(false)
    for (const s of watched) expect(live.get(s.row.id)).toBe(s)
    expect((await update).settings?.compactAt).toBe(0.7)
    off()
    expect(live.has(pinned)).toBe(false)
    expect(get('s0').items).toHaveLength(1)
    agents.stop(running)
    await until(() => get(running).status === 'idle')
  })

  it('结束即释放工具和回调，租约到期卸载展示记录，保留工具名和配置，重启读回所有条目', async () => {
    const { agents, live, create, get, run, close, dataDir } = await setup()
    const id = create()
    const off = agents.subscribe(id, () => {})
    await run(id)
    const s = live.get(id)!
    expect(s.mcp).toBeNull()
    expect(s.tools).toHaveLength(0)
    expect(s.token).toBe('')
    expect(s.active).toBeNull()
    s.loadedTools.push('additional_tool')
    const before = structuredClone(get(id))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    off()
    vi.advanceTimersByTime(RELEASE_AFTER_MS - 1)
    expect(live.get(id)).toBe(s)
    vi.advanceTimersByTime(1)
    expect(live.has(id)).toBe(false)
    vi.useRealTimers()
    const restored = get(id)
    expect(restored.items.map((item) => item.id)).toEqual(before.items.map((item) => item.id))
    expect(restored.items).toContainEqual(
      expect.objectContaining({ type: 'changes', undoable: false }),
    )
    expect(restored.settings).toEqual(before.settings)
    expect(live.get(id)?.loadedTools).toContain('additional_tool')
    await close()
    const restarted = await bootServer({ dataDir })
    expect(restarted.server.agents.get(id, 'local')).toEqual(restored)
  })

  it('关闭服务取消已有租约定时器，迟到的退订不会再调度或访问已关闭的数据库', async () => {
    const { server, agents, live, create, run, close } = await setup()
    const first = create(),
      second = create()
    const off = agents.subscribe(first, () => {})
    const late = agents.subscribe(second, () => {})
    await run(first)
    await run(second)
    const released = live.get(first)!,
      pending = live.get(second)!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    off()
    expect(released.releaseTimer).not.toBeNull()
    await close()
    expect(server.db.$client.open).toBe(false)
    expect(live.size).toBe(0)
    const save = vi.spyOn(SessionStore.prototype, 'save')
    late()
    expect(released.releaseTimer).toBeNull()
    expect(pending.releaseTimer).toBeNull()
    vi.advanceTimersByTime(RELEASE_AFTER_MS + 1)
    expect(save).not.toHaveBeenCalled()
  })
})

describe('展示条目恢复', () => {
  it('文字流与其他条目交错时只在持久化边界写入，重启后次序保持且取消的消息不会复活', async () => {
    const { create, agents, live, server, close, dataDir } = await setup()
    const id = create()
    const s = live.get(id)!
    const env = (agents as unknown as { env: SessionEnv }).env
    const store = new SessionStore(server.db)
    const saved = () => store.items(store.find(id)!)
    const text = { id: 't', type: 'text' as const, text: '流式', at: 1 }
    const queued = { id: 'q', type: 'user' as const, text: '插话', queued: true, at: 2 }
    pushLive(s, text)
    pushLive(s, { ...text, text: '流式内' })
    expect(saved()).toEqual([])
    push(env, s, queued)
    expect(saved()).toEqual([{ ...text, text: '流式内' }, queued])
    notice(env, s, '其他条目')
    push(env, s, { ...text, text: '流式内容' })
    cancelQueued(s)
    notice(env, s, '排队已取消')
    expect(saved()).toEqual(s.items)
    await close()
    const restarted = await bootServer({ dataDir })
    expect(restarted.server.agents.get(id, 'local')?.items).toEqual([
      { ...text, text: '流式内容' },
      expect.objectContaining({ type: 'notice', text: '其他条目' }),
      expect.objectContaining({ type: 'notice', text: '排队已取消' }),
    ])
  })
})

describe('已持久化的轮次边界', () => {
  it.each([1, 12])('含 %i 次工具交换时不会单独保留排队插话', async (count) => {
    const { agents, canvas, server, get } = await setup()
    const { id } = agents.create(canvas, 'local', 'builtin', { compactAt: 'off' })
    const transcript: ChatMessage[] = [{ role: 'user', content: '仅读取目标 A' }]
    for (let i = 0; i < count; i++) {
      const call = { id: 'c' + i, name: 'get_canvas', arguments: {} }
      transcript.push(
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolName: call.name, toolCallId: call.id, content: 'x'.repeat(24000) },
      )
    }
    transcript.push(
      { role: 'user', content: '接着处理这个' },
      { role: 'assistant', content: '处理完毕' },
    )
    server.db
      .insert(agentTurns)
      .values({
        id: 'old',
        session_id: id,
        state: 'completed',
        created_at: 1,
        transcript: JSON.stringify(transcript),
      })
      .run()
    const calls = vi.spyOn(server.plugins, 'call')
    await agents.send(id, 'local', '下一轮')
    await until(() => get(id).status === 'idle')
    const input = calls.mock.calls.find((c) => c[0] === 'text.chat')![2] as {
      messages: ChatMessage[]
    }
    const contents = input.messages.map((m) => m.content)
    expect(contents.includes('仅读取目标 A')).toBe(count === 1)
    expect(contents.includes('接着处理这个')).toBe(count === 1)
    expect(contents.includes('处理完毕')).toBe(count === 1)
    expect(get(id).context?.omittedRounds).toBe(count === 1 ? 0 : 1)
  })
})
