import type { AgentEvent, AgentSession, AgentSessionSummary, AgentSkill } from '@plein/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { api } from '../../api/client'
import { useAgent } from './store'

vi.mock('../../api/client', () => ({
  api: {
    agentSessions: vi.fn(),
    agentSession: vi.fn(),
    deleteAgentSession: vi.fn(),
    createAgentSession: vi.fn(),
    sendAgentMessage: vi.fn(),
    updateAgentSession: vi.fn(),
    resetAgentContext: vi.fn(),
    stopAgent: vi.fn(),
    undoAgentTurn: vi.fn(),
    decideAgentApproval: vi.fn(),
    reviseAgentEditPlan: vi.fn(),
  },
}))

/** 手动放行的应答：按顺序控制谁先到 */
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const session = (id: string) => ({ id, status: 'idle', items: [] }) as unknown as AgentSession
const summary = (id: string) => ({ id }) as unknown as AgentSessionSummary

/** 记下连过的事件流，看哪些被关掉了 */
class FakeEventSource {
  static CLOSED = 2
  static all: FakeEventSource[] = []
  closed = false
  readyState = 1
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  constructor(readonly url: string) {
    FakeEventSource.all.push(this)
  }
  close() {
    this.closed = true
  }
  emit(event: AgentEvent) {
    this.onmessage?.({ data: JSON.stringify(event) })
  }
}

const initial = useAgent.getState()
beforeEach(() => {
  FakeEventSource.all = []
  vi.stubGlobal('EventSource', FakeEventSource)
  useAgent.setState(initial, true)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.mocked(api.agentSession).mockReset()
  vi.mocked(api.agentSessions).mockReset()
  vi.mocked(api.deleteAgentSession).mockReset()
  vi.mocked(api.createAgentSession).mockReset()
  vi.mocked(api.sendAgentMessage).mockReset()
  vi.mocked(api.updateAgentSession).mockReset()
  vi.mocked(api.resetAgentContext).mockReset()
  vi.mocked(api.stopAgent).mockReset()
  vi.mocked(api.undoAgentTurn).mockReset()
  vi.mocked(api.decideAgentApproval).mockReset()
  vi.mocked(api.reviseAgentEditPlan).mockReset()
})

describe('助手模型与上下文配置', () => {
  it('新对话按智能体带上选择的模型，历史会话使用自己的配置', async () => {
    useAgent.setState({ canvasId: 'c1', agent: 'codex' })
    await useAgent.getState().setSettings({ model: 'fast', reasoningEffort: 'low' })
    useAgent.getState().setAgent('claude')
    await useAgent.getState().setSettings({ model: 'sonnet' })
    useAgent.getState().setAgent('codex')
    vi.mocked(api.createAgentSession).mockResolvedValue({ ...session('new'), agent: 'codex' })
    vi.mocked(api.sendAgentMessage).mockResolvedValue()
    vi.mocked(api.agentSessions).mockResolvedValue([])
    await useAgent.getState().send('新的消息')
    expect(api.createAgentSession).toHaveBeenCalledWith('c1', 'codex', {
      model: 'fast',
      reasoningEffort: 'low',
    })
    vi.mocked(api.agentSession).mockResolvedValue({
      ...session('old'),
      agent: 'claude',
      settings: { model: 'opus' },
    })
    await useAgent.getState().select('old')
    await useAgent.getState().send('继续旧消息')
    expect(api.sendAgentMessage).toHaveBeenLastCalledWith(
      'old',
      '继续旧消息',
      undefined,
      expect.any(Object),
    )
    expect(useAgent.getState().session?.settings).toEqual({ model: 'opus' })
    expect(useAgent.getState().modelPreferences.claude).toEqual({ model: 'sonnet' })
  })

  it('保存期间禁止发送与重复修改，失败保留配置和草稿', async () => {
    const original = { ...session('s1'), agent: 'codex' as const, settings: { model: 'fast' } }
    useAgent.setState({ canvasId: 'c1', session: original })
    useAgent.getState().setDraft('c1', '继续说')
    const pending = deferred<AgentSession>()
    vi.mocked(api.updateAgentSession).mockReturnValue(pending.promise)
    const save = useAgent.getState().setSettings({ model: 'deep' })
    await useAgent.getState().setSettings({ model: 'other' })
    await useAgent.getState().send('继续说')
    expect(api.updateAgentSession).toHaveBeenCalledTimes(1)
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
    expect(useAgent.getState().session).toBe(original)
    pending.resolve({ ...original, settings: { model: 'deep' } })
    await save
    expect(useAgent.getState().session?.settings).toEqual({ model: 'deep' })
    expect(useAgent.getState().drafts.c1?.text).toBe('继续说')
    vi.mocked(api.updateAgentSession).mockRejectedValue(new Error('目录不可用'))
    await useAgent.getState().setSettings({ model: 'invalid' })
    expect(useAgent.getState().session?.settings).toEqual({ model: 'deep' })
    expect(useAgent.getState().error).toBe('目录不可用')
    expect(useAgent.getState().pendingActions).toEqual({})
  })

  it('切换会话后忽略迟到的配置和重置结果', async () => {
    const original = { ...session('s1'), agent: 'codex' as const, settings: { model: 'fast' } }
    useAgent.setState({ canvasId: 'c1', session: original })
    const pending = deferred<AgentSession>()
    vi.mocked(api.updateAgentSession).mockReturnValue(pending.promise)
    const save = useAgent.getState().setSettings({ model: 'deep' })
    useAgent.getState().reset()
    pending.resolve({ ...original, settings: { model: 'deep' } })
    await save
    expect(useAgent.getState().session).toBeNull()
    expect(useAgent.getState().modelPreferences.codex).toBeUndefined()
    useAgent.setState({ session: original })
    const reset = deferred<AgentSession>()
    vi.mocked(api.resetAgentContext).mockReturnValue(reset.promise)
    const clearing = useAgent.getState().resetContext()
    useAgent.getState().reset()
    reset.resolve({ ...original, context: { source: 'unavailable', messages: 0, resetAt: 123 } })
    await clearing
    expect(useAgent.getState().session).toBeNull()
    expect(useAgent.getState().pendingActions).toEqual({})
  })

  it('运行中不能改配置或重置；configuration 事件更新当前会话', async () => {
    vi.mocked(api.agentSession).mockResolvedValue({ ...session('s1'), status: 'running' })
    useAgent.setState({ canvasId: 'c1' })
    await useAgent.getState().select('s1')
    await useAgent.getState().setSettings({ model: 'deep' })
    await useAgent.getState().resetContext()
    expect(api.updateAgentSession).not.toHaveBeenCalled()
    expect(api.resetAgentContext).not.toHaveBeenCalled()
    FakeEventSource.all.at(-1)!.emit({
      type: 'configuration',
      settings: { model: 'fast' },
      context: { source: 'provider', tokens: 1200, limit: 10000, messages: 3 },
    })
    expect(useAgent.getState().session?.context?.tokens).toBe(1200)
    expect(useAgent.getState().session?.settings?.model).toBe('fast')
  })
})

describe('同会话配置快照', () => {
  it('较新的 SSE 状态与回复不会被迟到重置快照覆盖', async () => {
    const original = { ...session('s1'), agent: 'codex' as const }
    vi.mocked(api.agentSession).mockResolvedValue(original)
    vi.mocked(api.agentSessions).mockResolvedValue([])
    useAgent.setState({ canvasId: 'c1' })
    await useAgent.getState().select('s1')
    const pending = deferred<AgentSession>()
    vi.mocked(api.resetAgentContext).mockReturnValue(pending.promise)
    const reset = useAgent.getState().resetContext()
    const events = FakeEventSource.all.at(-1)!
    events.emit({
      type: 'configuration',
      settings: {},
      context: { source: 'unavailable', messages: 0, resetAt: 123 },
    })
    events.emit({ type: 'status', status: 'running' })
    events.emit({
      type: 'item',
      item: { id: 'new-text', type: 'text', text: '另一窗口的新回复', at: 456 },
    })
    pending.resolve({ ...original, context: { source: 'unavailable', messages: 0, resetAt: 123 } })
    await reset
    expect(useAgent.getState().session?.status).toBe('running')
    expect(useAgent.getState().session?.items).toEqual([
      expect.objectContaining({ text: '另一窗口的新回复' }),
    ])
    expect(useAgent.getState().session?.context?.resetAt).toBe(123)
  })
})

describe('画布技能与本轮目标', () => {
  const skill = (id = 'plein:canvas-audit'): AgentSkill => ({
    id,
    name: 'canvas-audit',
    title: '检查画布',
    description: '检查',
    source: 'plein',
    enabled: true,
    selection: 'optional',
    prompt: '检查当前画布',
    capabilities: [],
    canToggle: true,
  })
  it('选择技能保留已有草稿，按画布保留，不自动创建会话或发送', () => {
    useAgent.setState({ canvasId: 'c1', agent: 'builtin' })
    useAgent.getState().chooseSkill('c1', skill(), 'builtin')
    expect(useAgent.getState().drafts.c1?.text).toBe('检查当前画布')
    useAgent.getState().setDraft('c1', '自己的目标')
    useAgent.getState().chooseSkill('c1', skill('plein:workflow'), 'builtin')
    expect(useAgent.getState().drafts.c1?.text).toBe('自己的目标')
    expect(useAgent.getState().selectedSkills.c1?.id).toBe('plein:workflow')
    useAgent.getState().chooseSkill('c2', skill(), 'builtin')
    expect(useAgent.getState().selectedSkills.c2).toBeUndefined()
    useAgent.getState().toggle(false)
    expect(useAgent.getState().selectedSkills.c1?.id).toBe('plein:workflow')
    expect(api.createAgentSession).not.toHaveBeenCalled()
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
  })
  it('发送冻结技能和选区，失败保留草稿，成功仅清理原本轮技能', async () => {
    useAgent.setState({ canvasId: 'c1', agent: 'builtin' })
    useAgent.getState().chooseSkill('c1', skill(), 'builtin')
    const pending = deferred<AgentSession>()
    const ids = ['a', 'b']
    vi.mocked(api.createAgentSession).mockReturnValue(pending.promise)
    vi.mocked(api.sendAgentMessage).mockRejectedValue(new Error('技能已停用'))
    const sending = useAgent.getState().send('检查当前画布', ids)
    ids.push('late')
    pending.resolve(session('s1'))
    await sending
    expect(api.sendAgentMessage).toHaveBeenCalledWith(
      's1',
      '检查当前画布',
      ['a', 'b'],
      expect.objectContaining({ skill: 'plein:canvas-audit' }),
    )
    expect(useAgent.getState().selectedSkills.c1?.id).toBe('plein:canvas-audit')
    expect(useAgent.getState().drafts.c1?.text).toBe('检查当前画布')
    vi.mocked(api.sendAgentMessage).mockResolvedValue()
    vi.mocked(api.agentSessions).mockResolvedValue([])
    await useAgent.getState().send('检查当前画布', ['a'])
    expect(useAgent.getState().selectedSkills.c1).toBeUndefined()
    expect(useAgent.getState().drafts.c1).toBeUndefined()
  })
  it('技能要求的选区被移除时保留草稿并提示，重新带上目标后可以发送', async () => {
    useAgent.setState({ canvasId: 'c1', agent: 'builtin' })
    const selected = { ...skill('plein:shot-revise'), selection: 'required' } as const
    const { chooseSkill, setDraft, excludeTarget, send, ask } = useAgent.getState()
    chooseSkill('c1', selected, 'builtin')
    setDraft('c1', '优化镜头')
    excludeTarget('c1', '["a"]', 'a')
    await send('优化镜头', ['a'])
    expect(useAgent.getState().error).toContain('请先选择')
    expect(useAgent.getState().drafts.c1?.text).toBe('优化镜头')
    expect(useAgent.getState().selectedSkills.c1?.id).toBe(selected.id)
    expect(api.createAgentSession).not.toHaveBeenCalled()
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
    ask()
    vi.mocked(api.createAgentSession).mockResolvedValue(session('s1'))
    vi.mocked(api.agentSessions).mockResolvedValue([])
    vi.mocked(api.sendAgentMessage).mockResolvedValue()
    await send('优化镜头', ['a'])
    expect(api.sendAgentMessage).toHaveBeenCalledWith(
      's1',
      '优化镜头',
      ['a'],
      expect.objectContaining({ skill: selected.id }),
    )
    expect(useAgent.getState().drafts.c1).toBeUndefined()
  })
  it('逐个排除与整体排除均作用于实际消息，主动处理重新带上目标', async () => {
    useAgent.setState({ canvasId: 'c1', session: { ...session('s1'), agent: 'builtin' } })
    vi.mocked(api.sendAgentMessage).mockResolvedValue()
    vi.mocked(api.agentSessions).mockResolvedValue([])
    useAgent.getState().excludeTarget('c1', '["a","b"]', 'a')
    await useAgent.getState().send('只处理b', ['a', 'b'])
    expect(api.sendAgentMessage).toHaveBeenLastCalledWith(
      's1',
      '只处理b',
      ['b'],
      expect.any(Object),
    )
    useAgent.getState().setExcludedSelection('c1', '["a","b"]')
    await useAgent.getState().send('不附带选区', ['a', 'b'])
    expect(api.sendAgentMessage).toHaveBeenLastCalledWith(
      's1',
      '不附带选区',
      undefined,
      expect.any(Object),
    )
    useAgent.getState().ask()
    expect(useAgent.getState().excludedTargets.c1).toBeUndefined()
    await useAgent.getState().send('重新处理', ['a', 'b'])
    expect(api.sendAgentMessage).toHaveBeenLastCalledWith(
      's1',
      '重新处理',
      ['a', 'b'],
      expect.any(Object),
    )
  })
  it('拒绝迟到或运行中选择，不将 Codex 原生技能发送到其他智能体', async () => {
    useAgent.setState({ canvasId: 'c1', agent: 'builtin' })
    useAgent.getState().chooseSkill('c1', skill(), 'codex')
    expect(useAgent.getState().selectedSkills).toEqual({})
    useAgent.setState({ session: { ...session('s1'), status: 'running' } })
    useAgent.getState().chooseSkill('c1', skill(), 'builtin')
    expect(useAgent.getState().selectedSkills).toEqual({})
    useAgent.setState({
      session: { ...session('s1'), status: 'idle', agent: 'builtin' },
      selectedSkills: {
        c1: { id: 'codex:x', name: 'x', title: 'x', source: 'codex', selection: 'optional' },
      },
    })
    await useAgent.getState().send('目标')
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
    expect(useAgent.getState().error).toContain('仅适用于 Codex')
  })
})

describe('运行中发送', () => {
  it('内置智能体运行中照常调用发送接口（服务端排队），CLI 驱动运行中不发送', async () => {
    vi.mocked(api.sendAgentMessage).mockResolvedValue()
    useAgent.setState({
      canvasId: 'c1',
      agent: 'builtin',
      session: { ...session('s1'), status: 'running', agent: 'builtin' },
    })
    await useAgent.getState().send('插一句')
    expect(api.sendAgentMessage).toHaveBeenCalledTimes(1)
    useAgent.setState({ session: { ...session('s1'), status: 'running', agent: 'claude' } })
    await useAgent.getState().send('不会发出')
    expect(api.sendAgentMessage).toHaveBeenCalledTimes(1)
  })
})

describe('助手草稿与发送生命周期', () => {
  it('关闭重开保留当前画布的参考排除，主动处理选区只重置当前画布', () => {
    useAgent.setState({ canvasId: 'c1', status: { enabled: true, agents: [] } })
    useAgent.getState().setExcludedSelection('c1', '["a"]')
    useAgent.getState().setExcludedSelection('c2', '["b"]')
    useAgent.getState().toggle(false)
    useAgent.getState().toggle(true)
    expect(useAgent.getState().excludedSelections).toEqual({ c1: '["a"]', c2: '["b"]' })
    const focus = useAgent.getState().focusSeq
    useAgent.getState().ask()
    expect(useAgent.getState().excludedSelections).toEqual({ c2: '["b"]' })
    expect(useAgent.getState().focusSeq).toBe(focus + 1)
  })
  it('按画布保留草稿，关闭面板和切换画布不覆盖其他草稿，空草稿移除', async () => {
    vi.mocked(api.agentSessions).mockResolvedValue([])
    await useAgent.getState().enter('c1')
    useAgent.getState().setDraft('c1', '第一块画布')
    useAgent.getState().toggle(false)
    await useAgent.getState().enter('c2')
    useAgent.getState().setDraft('c2', '第二块画布')
    expect(useAgent.getState().drafts).toEqual({
      c1: { text: '第一块画布' },
      c2: { text: '第二块画布' },
    })
    useAgent.getState().setDraft('c2', '')
    expect(useAgent.getState().drafts).toEqual({ c1: { text: '第一块画布' } })
  })

  it('待提交时阻止重复请求，冻结发送选项，迟到成功不清除修改后又相同的草稿', async () => {
    useAgent.setState({ canvasId: 'c1', agent: 'builtin', approval: 'rules', plan: false })
    useAgent.getState().setDraft('c1', '原稿')
    const pending = deferred<AgentSession>()
    vi.mocked(api.createAgentSession).mockReturnValue(pending.promise)
    vi.mocked(api.sendAgentMessage).mockResolvedValue(undefined)
    vi.mocked(api.agentSessions).mockResolvedValue([])
    const task = useAgent.getState().send('原稿', ['n1'])
    await useAgent.getState().send('重复发送')
    expect(api.createAgentSession).toHaveBeenCalledTimes(1)
    expect(useAgent.getState().sending.c1).toBe(true)
    useAgent.setState({ plan: true })
    useAgent.getState().setDraft('c1', '修改稿')
    useAgent.getState().setDraft('c1', '原稿')
    pending.resolve({ ...session('s1'), agent: 'builtin' })
    await task
    expect(api.sendAgentMessage).toHaveBeenCalledWith(
      's1',
      '原稿',
      ['n1'],
      expect.objectContaining({ plan: false }),
    )
    expect(useAgent.getState().drafts.c1?.text).toBe('原稿')
    expect(useAgent.getState().sending.c1).toBeUndefined()
  })

  it('失败保留原稿并释放发送状态，用户再次发送成功才清空', async () => {
    vi.useFakeTimers()
    try {
      useAgent.setState({ canvasId: 'c1', agent: 'builtin' })
      useAgent.getState().setDraft('c1', ' 原稿 ')
      vi.mocked(api.createAgentSession).mockRejectedValueOnce(new Error('发送失败'))
      await useAgent.getState().send('原稿')
      expect(useAgent.getState()).toMatchObject({
        error: '发送失败',
        sending: {},
        drafts: { c1: { text: ' 原稿 ' } },
      })
      vi.mocked(api.createAgentSession).mockResolvedValue({ ...session('s1'), agent: 'builtin' })
      vi.mocked(api.sendAgentMessage).mockResolvedValue(undefined)
      vi.mocked(api.agentSessions).mockResolvedValue([])
      await useAgent.getState().send('原稿')
      expect(useAgent.getState().drafts).toEqual({})
      expect(useAgent.getState().sending).toEqual({})
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('创建会话期间换画布或重置会话，不发送旧请求，也不清除原画布草稿', async () => {
    vi.mocked(api.agentSessions).mockResolvedValue([])
    for (const change of ['canvas', 'reset']) {
      useAgent.setState({ canvasId: 'c1', session: null, agent: 'builtin' })
      useAgent.getState().setDraft('c1', '原画布草稿')
      const pending = deferred<AgentSession>()
      vi.mocked(api.createAgentSession).mockReturnValue(pending.promise)
      const task = useAgent.getState().send('原画布草稿')
      if (change === 'canvas') await useAgent.getState().enter('c2')
      else useAgent.getState().reset()
      pending.resolve({ ...session('s1'), agent: 'builtin' })
      await task
      expect(api.sendAgentMessage).not.toHaveBeenCalled()
      expect(useAgent.getState().session).toBeNull()
      expect(useAgent.getState().drafts.c1?.text).toBe('原画布草稿')
      expect(useAgent.getState().sending).toEqual({})
    }
  })
})

describe('智能体会话', () => {
  it('重连快照显示新轮次运行中时，旧完成反馈计时器不把心情恢复为空闲', async () => {
    vi.useFakeTimers()
    try {
      useAgent.setState({ canvasId: 'timer-canvas' })
      vi.mocked(api.agentSession).mockResolvedValue(session('active'))
      vi.mocked(api.agentSessions).mockResolvedValue([])
      await useAgent.getState().select('active')
      const stream = FakeEventSource.all.at(-1)!
      stream.emit({ type: 'status', status: 'running' })
      stream.emit({ type: 'status', status: 'idle' })
      expect(useAgent.getState().mood).toBe('happy')
      stream.emit({ type: 'session', session: { ...session('active'), status: 'running' } })
      vi.advanceTimersByTime(5000)
      expect(useAgent.getState().mood).toBe('working')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })
  it.each([
    ['completed', 'happy'],
    ['failed', 'sad'],
    ['stopped', 'idle'],
    ['interrupted', 'idle'],
  ] as const)('自动重连快照补回 %s 的通知与列表，不重复提示', async (state, mood) => {
    vi.useFakeTimers()
    try {
      useAgent.setState({ canvasId: 'reconnect-canvas', open: false })
      vi.mocked(api.agentSession).mockResolvedValue({ ...session('active'), status: 'running' })
      vi.mocked(api.agentSessions).mockResolvedValue([summary('active')])
      await useAgent.getState().select('active')
      const stream = FakeEventSource.all.at(-1)!
      const snapshot = {
        ...session('active'),
        lastTurn: { id: 'finished-turn', state, runs: [], groups: [] },
      }
      stream.emit({ type: 'session', session: snapshot })
      expect(useAgent.getState()).toMatchObject({ unread: true, mood, session: { status: 'idle' } })
      await Promise.resolve()
      expect(api.agentSessions).toHaveBeenCalledTimes(1)
      useAgent.setState({ open: true, unread: false })
      stream.emit({ type: 'session', session: snapshot })
      expect(useAgent.getState().unread).toBe(false)
      expect(api.agentSessions).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })
  it('连接彻底关闭后只重连订阅，重复重连与旧流迟到事件不影响新状态', async () => {
    vi.mocked(api.agentSession).mockResolvedValue({ ...session('stream'), agent: 'builtin' })
    useAgent.setState({ canvasId: 'c1' })
    await useAgent.getState().select('stream')
    useAgent.getState().setDraft('c1', '重连草稿')
    const first = FakeEventSource.all.at(-1)!
    first.readyState = FakeEventSource.CLOSED
    first.onerror?.()
    expect(useAgent.getState().connectionError).toContain('连接已断开')
    await useAgent.getState().send('重连草稿')
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
    useAgent.getState().reconnect()
    useAgent.getState().reconnect()
    expect(FakeEventSource.all).toHaveLength(2)
    expect(first.closed).toBe(true)
    first.onerror?.()
    first.emit({ type: 'session', session: session('obsolete') })
    expect(useAgent.getState()).toMatchObject({
      reconnecting: true,
      connectionError: null,
      session: { id: 'stream' },
    })
    const current = FakeEventSource.all.at(-1)!
    useAgent.setState({ mood: 'working', session: { ...session('stream'), status: 'running' } })
    current.emit({ type: 'session', session: { ...session('stream'), title: '补回最新状态' } })
    expect(useAgent.getState()).toMatchObject({
      reconnecting: false,
      mood: 'happy',
      connectionError: null,
      session: { title: '补回最新状态' },
    })
    expect(useAgent.getState().drafts.c1?.text).toBe('重连草稿')
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
    expect(api.createAgentSession).not.toHaveBeenCalled()
  })
  it.each([false, true])('详情读取失败阻止误发和误建，已有会话=%s', async (hasCurrent) => {
    useAgent.setState({
      canvasId: 'detail-canvas',
      agent: 'builtin',
      session: hasCurrent ? { ...session('old'), agent: 'builtin' } : null,
    })
    vi.mocked(api.agentSession).mockRejectedValue(new Error('目标详情不可读'))
    vi.mocked(api.createAgentSession).mockResolvedValue({
      ...session('unexpected'),
      agent: 'builtin',
    })
    vi.mocked(api.sendAgentMessage).mockResolvedValue(undefined)
    await useAgent.getState().select('target')
    expect(useAgent.getState().selectionError).toEqual({ id: 'target', message: '目标详情不可读' })
    await useAgent.getState().send('发给目标的消息')
    expect(api.createAgentSession).not.toHaveBeenCalled()
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
  })
  it('详情重试去重，明确返回原对话后迟到详情不能切换会话', async () => {
    const pending = deferred<AgentSession>()
    useAgent.setState({
      canvasId: 'detail-canvas',
      agent: 'builtin',
      session: { ...session('old'), agent: 'builtin' },
    })
    vi.mocked(api.agentSession)
      .mockRejectedValueOnce(new Error('详情暂不可读'))
      .mockReturnValue(pending.promise)
    vi.mocked(api.sendAgentMessage).mockResolvedValue(undefined)
    vi.mocked(api.agentSessions).mockResolvedValue([])
    await useAgent.getState().select('target')
    const retry = useAgent.getState().select('target')
    await useAgent.getState().select('target')
    expect(api.agentSession).toHaveBeenCalledTimes(2)
    useAgent.getState().cancelSelection()
    pending.resolve({ ...session('target'), agent: 'builtin' })
    await retry
    expect(useAgent.getState()).toMatchObject({
      session: { id: 'old' },
      selectionError: null,
      selecting: null,
    })
    await useAgent.getState().send('明确继续原对话')
    expect(api.sendAgentMessage).toHaveBeenCalledWith(
      'old',
      '明确继续原对话',
      undefined,
      expect.any(Object),
    )
  })
  it('首次历史列表未返回时保留草稿并阻止创建和发送', async () => {
    const pending = deferred<AgentSessionSummary[]>()
    vi.mocked(api.agentSessions).mockReturnValue(pending.promise)
    vi.mocked(api.agentSession).mockResolvedValue({ ...session('history'), agent: 'builtin' })
    vi.mocked(api.createAgentSession).mockResolvedValue({
      ...session('unexpected'),
      agent: 'builtin',
    })
    vi.mocked(api.sendAgentMessage).mockResolvedValue(undefined)
    const entering = useAgent.getState().enter('loading-canvas')
    useAgent.getState().setDraft('loading-canvas', '等待期间的草稿')
    await useAgent.getState().send('等待期间的草稿')
    expect(api.createAgentSession).not.toHaveBeenCalled()
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
    pending.resolve([summary('history')])
    await entering
    expect(useAgent.getState().session?.id).toBe('history')
    expect(useAgent.getState().drafts['loading-canvas']?.text).toBe('等待期间的草稿')
  })
  it('历史失败后阻止误发，重复重试不重复加载，主动新对话使迟到历史失效', async () => {
    const pending = deferred<AgentSessionSummary[]>()
    vi.mocked(api.agentSessions)
      .mockRejectedValueOnce(new Error('历史暂不可读'))
      .mockReturnValue(pending.promise)
    await useAgent.getState().enter('failed-canvas')
    expect(useAgent.getState()).toMatchObject({
      loadingHistory: false,
      historyError: '历史暂不可读',
    })
    useAgent.getState().setDraft('failed-canvas', '失败后保留的草稿')
    await useAgent.getState().send('失败后保留的草稿')
    expect(api.createAgentSession).not.toHaveBeenCalled()
    const retry = useAgent.getState().enter('failed-canvas', true)
    await useAgent.getState().enter('failed-canvas', true)
    expect(api.agentSessions).toHaveBeenCalledTimes(2)
    useAgent.getState().reset()
    pending.resolve([summary('old-history')])
    await retry
    expect(useAgent.getState()).toMatchObject({
      loadingHistory: false,
      historyError: null,
      session: null,
    })
    expect(useAgent.getState().drafts['failed-canvas']?.text).toBe('失败后保留的草稿')
    expect(api.agentSession).not.toHaveBeenCalled()
  })
  it('删除会话后，删除前发出的列表刷新不能恢复已删除项', async () => {
    const pending = deferred<AgentSessionSummary[]>()
    vi.mocked(api.agentSession).mockResolvedValue({ ...session('current'), agent: 'builtin' })
    vi.mocked(api.agentSessions).mockReturnValue(pending.promise)
    vi.mocked(api.sendAgentMessage).mockResolvedValue(undefined)
    vi.mocked(api.deleteAgentSession).mockResolvedValue(undefined)
    useAgent.setState({
      canvasId: 'c1',
      agent: 'builtin',
      sessions: [summary('current'), summary('old')],
    })
    await useAgent.getState().select('current')
    await useAgent.getState().send('继续')
    await useAgent.getState().remove('old')
    expect(useAgent.getState().sessions).toEqual([summary('current')])
    pending.resolve([summary('current'), summary('old')])
    await pending.promise
    expect(useAgent.getState().sessions).toEqual([summary('current')])
    expect(useAgent.getState().session?.id).toBe('current')
  })
  it('删除期间切换画布，返回后旧列表过滤确认删除项且保留其他会话', async () => {
    const pending = deferred<void>()
    vi.mocked(api.deleteAgentSession).mockReturnValue(pending.promise)
    vi.mocked(api.agentSessions).mockImplementation(async (id) =>
      id === 'c1' ? [summary('deleted'), summary('kept')] : [summary('other-canvas')],
    )
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    useAgent.setState({ canvasId: 'c1', sessions: [summary('deleted'), summary('kept')] })
    const removing = useAgent.getState().remove('deleted')
    await useAgent.getState().enter('c2')
    pending.resolve()
    await removing
    expect(useAgent.getState().sessions).toEqual([summary('other-canvas')])
    expect(useAgent.getState().session?.id).toBe('other-canvas')
    await useAgent.getState().enter('c1')
    expect(useAgent.getState().sessions).toEqual([summary('kept')])
    expect(useAgent.getState().session?.id).toBe('kept')
    expect(api.agentSession).not.toHaveBeenCalledWith('deleted')
  })
  it('打开其他智能体历史后续聊原会话，新对话仍使用用户默认选择', async () => {
    useAgent.setState({ canvasId: 'c1', agent: 'builtin' })
    vi.mocked(api.agentSession).mockResolvedValue({ ...session('history'), agent: 'codex' })
    vi.mocked(api.createAgentSession).mockResolvedValue({ ...session('new'), agent: 'builtin' })
    vi.mocked(api.sendAgentMessage).mockResolvedValue(undefined)
    vi.mocked(api.agentSessions).mockResolvedValue([])
    await useAgent.getState().select('history')
    await useAgent.getState().send('继续刚才的讨论')
    expect(api.createAgentSession).not.toHaveBeenCalled()
    expect(api.sendAgentMessage).toHaveBeenLastCalledWith(
      'history',
      '继续刚才的讨论',
      undefined,
      expect.any(Object),
    )
    expect(useAgent.getState().agent).toBe('builtin')
    useAgent.getState().reset()
    await useAgent.getState().send('另开一段')
    expect(api.createAgentSession).toHaveBeenCalledWith('c1', 'builtin')
    expect(api.sendAgentMessage).toHaveBeenLastCalledWith(
      'new',
      '另开一段',
      undefined,
      expect.any(Object),
    )
  })
  it('重新检查期间不接受重复检查或批准，迟到失败不返回旧错误', async () => {
    useAgent.setState({ canvasId: 'c1', session: session('s1') })
    const pending = deferred<void>()
    vi.mocked(api.reviseAgentEditPlan).mockReturnValue(
      pending.promise.then(() => {
        throw new Error('旧方案失败')
      }),
    )
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    const first = useAgent.getState().revisePlan('approval', [])
    const second = useAgent.getState().revisePlan('approval', [])
    const approval = useAgent.getState().decide('approval', true)
    expect(api.reviseAgentEditPlan).toHaveBeenCalledTimes(1)
    expect(api.decideAgentApproval).not.toHaveBeenCalled()
    await useAgent.getState().select('s2')
    pending.resolve()
    const [result] = await Promise.all([first, second, approval])
    expect(result).toBeUndefined()
    expect(useAgent.getState().pendingActions).toEqual({})
  })
  it('确认期间不重复提交相反选择，切换会话后迟到错误不串入', async () => {
    useAgent.setState({ canvasId: 'c1', session: session('s1') })
    const pending = deferred<void>()
    vi.mocked(api.decideAgentApproval).mockReturnValue(
      pending.promise.then(() => {
        throw new Error('旧确认失败')
      }),
    )
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    const first = useAgent.getState().decide('approval', true)
    const second = useAgent.getState().decide('approval', false)
    expect(api.decideAgentApproval).toHaveBeenCalledTimes(1)
    await useAgent.getState().select('s2')
    pending.resolve()
    await Promise.all([first, second])
    expect(useAgent.getState().error).toBeNull()
    expect(useAgent.getState().pendingActions).toEqual({})
  })
  it('停止失败显示错误，待处理时不重复停止，状态释放后允许手动再试', async () => {
    useAgent.setState({ canvasId: 'c1', session: session('s1') })
    const pending = deferred<void>()
    vi.mocked(api.stopAgent).mockReturnValue(
      pending.promise.then(() => {
        throw new Error('停止失败')
      }),
    )
    const first = useAgent.getState().stop()
    const second = useAgent.getState().stop()
    expect(api.stopAgent).toHaveBeenCalledTimes(1)
    pending.resolve()
    await Promise.all([first, second])
    expect(useAgent.getState().error).toBe('停止失败')
    vi.mocked(api.stopAgent).mockResolvedValue(undefined)
    await useAgent.getState().stop()
    expect(api.stopAgent).toHaveBeenCalledTimes(2)
    expect(useAgent.getState().error).toBeNull()
  })

  it('旧会话的停止或撤销失败不覆盖切换后的会话，重复撤销只提交一次', async () => {
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    for (const action of ['stop', 'undo']) {
      useAgent.setState({ canvasId: 'c1', session: session('s1') })
      const pending = deferred<void>()
      const failed = pending.promise.then(() => {
        throw new Error('旧会话操作失败')
      })
      vi.mocked(api.stopAgent).mockReturnValue(failed)
      vi.mocked(api.undoAgentTurn).mockReturnValue(failed)
      const run = () =>
        action === 'stop' ? useAgent.getState().stop() : useAgent.getState().undoTurn('t1')
      const first = run()
      const duplicate = run()
      expect(action === 'stop' ? api.stopAgent : api.undoAgentTurn).toHaveBeenCalledTimes(1)
      await useAgent.getState().select('s2')
      pending.resolve()
      await Promise.all([first, duplicate])
      expect(useAgent.getState().error).toBeNull()
      vi.mocked(api.stopAgent).mockClear()
      vi.mocked(api.undoAgentTurn).mockClear()
    }
  })
  it('删除当前会话不取消用户正在打开的另一会话', async () => {
    const pending = deferred<AgentSession>()
    vi.mocked(api.agentSession).mockReturnValue(pending.promise)
    vi.mocked(api.deleteAgentSession).mockResolvedValue(undefined)
    useAgent.setState({ canvasId: 'c1', session: session('old') })
    const opening = useAgent.getState().select('next')
    await useAgent.getState().remove('old')
    pending.resolve(session('next'))
    await opening
    expect(useAgent.getState().session?.id).toBe('next')
  })
  it('删除正在打开的会话后，迟到内容不再恢复已删除会话', async () => {
    const pending = deferred<AgentSession>()
    vi.mocked(api.agentSession).mockReturnValue(pending.promise)
    vi.mocked(api.deleteAgentSession).mockResolvedValue(undefined)
    useAgent.setState({ canvasId: 'c1', sessions: [summary('s1')] })
    const opening = useAgent.getState().select('s1')
    await useAgent.getState().remove('s1')
    pending.resolve(session('s1'))
    await opening
    expect(useAgent.getState().session).toBeNull()
    expect(useAgent.getState().sessions).toEqual([])
  })

  it('切换会话期间不向旧会话发送，删除请求等待中不重复删除', async () => {
    const opening = deferred<AgentSession>()
    const removing = deferred<void>()
    vi.mocked(api.agentSession).mockReturnValue(opening.promise)
    vi.mocked(api.deleteAgentSession).mockReturnValue(removing.promise)
    useAgent.setState({
      canvasId: 'c1',
      agent: 'builtin',
      session: { ...session('old'), agent: 'builtin' },
    })
    const selectTask = useAgent.getState().select('next')
    await useAgent.getState().send('不能发到旧会话')
    expect(api.sendAgentMessage).not.toHaveBeenCalled()
    const removeTask = useAgent.getState().remove('other')
    const duplicate = useAgent.getState().remove('other')
    expect(api.deleteAgentSession).toHaveBeenCalledTimes(1)
    removing.resolve()
    await Promise.all([removeTask, duplicate])
    opening.resolve(session('next'))
    await selectTask
    expect(useAgent.getState().session?.id).toBe('next')
  })

  it('删除失败的旧画布应答不污染当前画布', async () => {
    const pending = deferred<void>()
    vi.mocked(api.deleteAgentSession).mockReturnValue(
      pending.promise.then(() => {
        throw new Error('旧画布删除失败')
      }),
    )
    vi.mocked(api.agentSessions).mockResolvedValue([])
    useAgent.setState({ canvasId: 'c1' })
    const task = useAgent.getState().remove('old')
    await useAgent.getState().enter('c2')
    pending.resolve()
    await task
    expect(useAgent.getState().error).toBeNull()
  })
  it('保存轮次清算状态，停止和中断不显示为生成失败；旧事件流不会覆盖当前会话', async () => {
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    vi.mocked(api.agentSessions).mockResolvedValue([])
    useAgent.setState({ canvasId: 'c1' })
    await useAgent.getState().select('a')
    const first = FakeEventSource.all.at(-1)!
    first.emit({
      type: 'status',
      status: 'running',
      lastTurn: { id: 't1', state: 'running', runs: [], groups: [] },
    })
    first.emit({
      type: 'status',
      status: 'idle',
      lastTurn: { id: 't1', state: 'stopped', runs: [{ nodeId: 'n', runId: 'r' }], groups: ['g'] },
    })
    expect(useAgent.getState()).toMatchObject({
      mood: 'idle',
      session: {
        status: 'idle',
        lastTurn: { state: 'stopped', runs: [{ runId: 'r' }], groups: ['g'] },
      },
    })
    await useAgent.getState().select('b')
    first.emit({ type: 'session', session: session('a') })
    expect(useAgent.getState().session?.id).toBe('b')
    const current = FakeEventSource.all.at(-1)!
    current.emit({
      type: 'session',
      session: {
        ...session('b'),
        lastTurn: { id: 't2', state: 'interrupted', runs: [], groups: [] },
      },
    })
    expect(useAgent.getState().session?.lastTurn?.state).toBe('interrupted')
  })
  it('连点两个会话，先点的晚到也不会盖掉后点的', async () => {
    const pending = { a: deferred<AgentSession>(), b: deferred<AgentSession>() }
    vi.mocked(api.agentSession).mockImplementation((id) => pending[id as 'a' | 'b'].promise)
    useAgent.setState({ canvasId: 'c1' })
    const a = useAgent.getState().select('a')
    const b = useAgent.getState().select('b')
    pending.b.resolve(session('b'))
    await b
    pending.a.resolve(session('a'))
    await a
    expect(useAgent.getState().session?.id).toBe('b')
    // 只连了 b 的事件流
    expect(FakeEventSource.all.map((s) => s.url)).toEqual([expect.stringContaining('b')])
  })

  it('切到别的画布后，上一块画布晚到的会话列表丢掉', async () => {
    const pending = { c1: deferred<AgentSessionSummary[]>(), c2: deferred<AgentSessionSummary[]>() }
    vi.mocked(api.agentSessions).mockImplementation((id) => pending[id as 'c1' | 'c2'].promise)
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    const first = useAgent.getState().enter('c1')
    const second = useAgent.getState().enter('c2')
    pending.c2.resolve([summary('s2')])
    await second
    pending.c1.resolve([summary('s1')])
    await first
    const s = useAgent.getState()
    expect(s.canvasId).toBe('c2')
    expect(s.sessions).toEqual([summary('s2')])
    expect(s.session?.id).toBe('s2')
    expect(api.agentSession).not.toHaveBeenCalledWith('s1')
  })

  it('删掉当前会话时回到空白对话并断开事件流；删失败时保留', async () => {
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    useAgent.setState({ canvasId: 'c1', sessions: [summary('s1'), summary('s2')] })
    await useAgent.getState().select('s1')
    vi.mocked(api.deleteAgentSession).mockRejectedValueOnce(new Error('忙'))
    await useAgent.getState().remove('s1')
    expect(useAgent.getState()).toMatchObject({ session: { id: 's1' }, error: '忙' })
    expect(useAgent.getState().deletedSessions).toEqual({})
    vi.mocked(api.deleteAgentSession).mockResolvedValueOnce(undefined)
    await useAgent.getState().remove('s1')
    const s = useAgent.getState()
    expect(s.session).toBeNull()
    expect(s.sessions).toEqual([summary('s2')])
    expect(FakeEventSource.all[0]!.closed).toBe(true)
  })

  it('删掉别的会话不影响当前会话', async () => {
    vi.mocked(api.agentSession).mockImplementation(async (id) => session(id))
    vi.mocked(api.deleteAgentSession).mockResolvedValue(undefined)
    useAgent.setState({ canvasId: 'c1', sessions: [summary('s1'), summary('s2')] })
    await useAgent.getState().select('s1')
    await useAgent.getState().remove('s2')
    expect(useAgent.getState().session?.id).toBe('s1')
    expect(useAgent.getState().sessions).toEqual([summary('s1')])
  })
})

describe('会话事件流', () => {
  async function open() {
    useAgent.setState({ canvasId: 'c1', sessions: [summary('a'), summary('b')] })
    vi.mocked(api.agentSession).mockResolvedValue(session('a'))
    await useAgent.getState().select('a')
    return FakeEventSource.all.at(-1)!
  }

  it('按 UTF-16 偏移追加文字，缺口重连后用新快照替换，迟到的旧消息无效', async () => {
    const es = await open()
    expect(es.url).toContain('?text=delta')
    const item = { id: 't', type: 'text' as const, text: '画🙂', at: 1 }
    es.emit({ type: 'item', item })
    es.emit({ type: 'text_delta', id: 't', offset: 3, text: '布', at: 2 })
    expect(useAgent.getState().session?.items).toEqual([{ ...item, text: '画🙂布', at: 2 }])
    es.emit({ type: 'text_delta', id: 't', offset: 3, text: '重复', at: 3 })
    const fresh = FakeEventSource.all.at(-1)!
    expect(es.closed).toBe(true)
    expect(fresh).not.toBe(es)
    expect(useAgent.getState().reconnecting).toBe(true)
    fresh.emit({
      type: 'session',
      session: { ...session('a'), items: [{ ...item, text: '恢复' }] },
    })
    fresh.emit({ type: 'text_delta', id: 't', offset: 2, text: '中', at: 4 })
    expect(useAgent.getState().session?.items).toEqual([{ ...item, text: '恢复中', at: 4 }])
    fresh.emit({ type: 'item', item: { ...item, text: '最终内容' } })
    es.emit({ type: 'deleted', id: 'a' })
    expect(useAgent.getState().session?.items).toEqual([{ ...item, text: '最终内容' }])
  })

  it('另一窗口删除时终止连接并刷新列表，旧列表和旧事件不能恢复已删会话', async () => {
    const es = await open()
    vi.mocked(api.agentSessions).mockResolvedValue([summary('a'), summary('b'), summary('c')])
    es.emit({ type: 'deleted', id: 'a' })
    es.emit({ type: 'session', session: session('a') })
    await Promise.resolve()
    expect(es.closed).toBe(true)
    expect(FakeEventSource.all).toHaveLength(1)
    expect(api.agentSessions).toHaveBeenCalledWith('c1')
    expect(useAgent.getState().session).toBeNull()
    expect(useAgent.getState().sessions.map((s) => s.id)).toEqual(['b', 'c'])
    expect(useAgent.getState().connectionError).toBeNull()
  })

  it('旧会话被删时，另一项尚在加载的选择继续生效', async () => {
    const es = await open()
    const incoming = deferred<AgentSession>()
    vi.mocked(api.agentSession).mockReturnValue(incoming.promise)
    vi.mocked(api.agentSessions).mockResolvedValue([summary('b')])
    const selecting = useAgent.getState().select('b')
    es.emit({ type: 'deleted', id: 'a' })
    expect(useAgent.getState().selecting).toBe('b')
    incoming.resolve(session('b'))
    await selecting
    expect(useAgent.getState().session?.id).toBe('b')
    expect(FakeEventSource.all.at(-1)?.closed).toBe(false)
  })
})
