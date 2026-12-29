import { setImmediate } from 'node:timers/promises'
import { deleteElements } from '@plein/doc'
import type { ChatMessage, ProviderOutput } from '@plein/plugin-sdk'
import type { AgentItem } from '@plein/protocol'
import { describe, expect, it, vi } from 'vite-plus/test'
import { agentSessions, agentTurns } from '../storage/schema'
import { addNode, bootServer, createCanvas, mockSettings, request, until } from '../testing'

const reply = (text: string): ProviderOutput => ({ type: 'text', text })
const tool = (name: string, args: Record<string, unknown>): ProviderOutput => ({
  type: 'tool_calls',
  calls: [{ name, id: name, arguments: args }],
})

function gate() {
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  return { ready, release }
}

/** 仅替换对话模型的回复，保留路由、会话、工具与任务的实际执行。 */
async function setup(legacy?: AgentItem[]) {
  const { server } = await bootServer()
  const { id: canvasId, doc } = await createCanvas(server)
  const { agents, db, plugins } = server
  const id = legacy ? 'legacy' : agents.create(canvasId, 'local', 'builtin').id
  if (legacy)
    db.insert(agentSessions)
      .values({
        id,
        canvas_id: canvasId,
        owner_id: 'local',
        agent: 'builtin',
        title: '旧对话',
        items: JSON.stringify(legacy),
        created_at: 1,
        updated_at: 1,
      })
      .run()
  const post = (suffix: string, body: unknown = {}) =>
    request(server, `/api/agent/sessions/${id}/${suffix}`, {
      method: 'POST',
      body: JSON.stringify(body),
    })
  const send = async (text: string, fields: Record<string, unknown> = {}) => {
    expect((await post('messages', { text, ...fields })).status).toBe(202)
  }
  const read = () => agents.get(id, 'local')!
  const idle = () => until(() => read().status === 'idle')
  const calls: ChatMessage[][] = []
  const chat = (
    answer: (step: number, messages: ChatMessage[]) => ProviderOutput | Promise<ProviderOutput>,
  ) => {
    const original = plugins.call.bind(plugins)
    plugins.call = async (cap, ref, input, opts) => {
      if (cap !== 'text.chat') return original(cap, ref, input, opts)
      const { messages } = input as { messages: ChatMessage[] }
      const step = calls.push(structuredClone(messages)) - 1
      return { outputs: [await answer(step, messages)], assets: [] }
    }
  }
  return { server, id, doc, send, post, read, idle, chat, calls }
}

describe('内置助手的轮次边界', () => {
  it.each([0, 1, 2])('手动删除第二轮的 %i 个节点后，撤销不会越过该轮', async (count) => {
    const f = await setup()
    f.chat((step) => {
      if (step === 1 || step === 3) return reply('完成')
      const nodes = step === 0 ? ['甲'] : ['乙', '丙']
      return {
        type: 'tool_calls',
        calls: nodes.map((text) => ({
          id: text,
          name: 'create_node',
          arguments: { type: 'plein/text', params: { text } },
        })),
      }
    })
    const cards = () => f.read().items.filter((i) => i.type === 'changes')
    await f.send('建一个')
    await f.idle()
    await f.send('再建两个')
    await f.idle()
    const [first, second] = cards()
    expect(first!.created).toHaveLength(1)
    expect(second!.created).toHaveLength(2)
    if (count) deleteElements(f.doc, second!.created.slice(0, count))
    expect((await f.post(`turns/${second!.turn}/undo`)).status).toBe(204)
    expect([...f.doc.elements()].map((e) => e.id)).toEqual(first!.created)
    expect(cards()).toMatchObject([{ undoable: true }, { undone: true, undoable: false }])
    expect((await f.post(`turns/${first!.turn}/undo`)).status).toBe(204)
    expect([...f.doc.elements()]).toHaveLength(0)
  })

  it.each(['先批准', '先等待', '未取结果'])(
    '审批目标被删除，%s也不会产生未处理的拒绝',
    async (order) => {
      const f = await setup()
      const node = addNode(f.doc, 'plein/image', { params: { prompt: '山' } })
      const next = gate()
      f.chat(async (step, messages) => {
        if (step === 0) return tool('run_node', { id: node })
        if (step === 1 && order !== '先等待') await next.ready
        if (step === 1 && order !== '未取结果') {
          const { approval_id } = JSON.parse(String(messages.at(-1)!.content))
          return tool('await_approval', { approval_id })
        }
        return reply('完成')
      })
      await f.send('生成', { approval: 'always' })
      const card = await until(() =>
        f.read().items.find((i) => i.type === 'approval' && i.status === 'pending'),
      )
      if (order === '先等待')
        await until(() =>
          f.read().items.some((i) => i.type === 'tool' && i.name === 'await_approval'),
        )
      deleteElements(f.doc, [node])
      expect((await f.post('approvals/' + card.id, { allow: true })).status).toBe(204)
      await setImmediate()
      next.release()
      await f.idle()
      expect(f.read().lastTurn?.state).toBe('completed')
      if (order !== '未取结果') expect(f.calls.at(-1)!.at(-1)!.content).toContain('节点不存在')
      expect(f.read().lastTurn?.runs).toEqual([])
    },
  )

  it('计划模式下自动接续的下一轮要独立确认，不能改动旧卡片', async () => {
    const f = await setup()
    f.chat(async (step, messages) => {
      if (step === 0) return tool('propose_plan', { steps: ['检查画布'] })
      if (step === 1)
        return tool('await_approval', {
          approval_id: JSON.parse(String(messages.at(-1)!.content)).approval_id,
        })
      if (step === 2) await f.send('再建节点', { plan: true })
      if (step === 3) return tool('create_node', { type: 'plein/text' })
      if (step === 4) return tool('update_plan', { step: 1, status: 'done' })
      return reply('完成')
    })
    await f.send('检查', { plan: true })
    const card = await until(() => f.read().items.find((i) => i.type === 'plan'))
    const first = f.read().lastTurn!.id
    expect((await f.post('approvals/' + card.id, { allow: true })).status).toBe(204)
    await f.idle()
    expect(f.read().lastTurn!.id).not.toBe(first)
    expect(f.calls[3]!.at(-1)!.content).toContain('计划模式')
    expect(f.calls[4]!.at(-1)!.content).toContain('用户同意后才能')
    expect(f.calls[5]!.at(-1)!.content).toContain('还没有用户同意的计划')
    expect(f.read().items.find((it) => it.id === card.id)).toMatchObject({
      status: 'approved',
      steps: [{ status: 'todo' }],
    })
    expect([...f.doc.elements()]).toHaveLength(0)
  })

  it('同选区插话并入本轮，换目标和移除目标保序开新轮，工具只看到本轮选区', async () => {
    const f = await setup()
    const a = addNode(f.doc, 'plein/text')
    const b = addNode(f.doc, 'plein/text')
    const turns: string[] = []
    f.chat(async (step) => {
      turns.push(f.read().lastTurn!.id)
      if (step === 0) {
        await f.send('补充甲', { selection: [a] })
        await f.send('再看乙', { selection: [b] })
        await f.send('回到甲', { selection: [a] })
        await f.send('不带选区')
      }
      return step % 2 === 0 ? tool('ui_get_selection', {}) : reply('完成')
    })
    await f.send('看甲', { selection: [a] })
    await f.idle()
    expect(new Set(turns).size).toBe(4)
    const users = f.read().items.filter((i) => i.type === 'user')
    expect(users.map((i) => i.selection)).toEqual([[a], [a], [b], [a], undefined])
    expect(users.some((i) => i.queued)).toBe(false)
    expect(f.calls[1]!.at(-1)!.content).toContain('补充甲')
    expect(JSON.stringify(f.calls[1])).not.toContain('再看乙')
    for (const [i, selection] of [[a], [b], [a], []].entries()) {
      const start = f.calls[i * 2]!.at(-1)!
      if (selection.length) expect(start.content).toContain(selection[0]!)
      else expect(start.content).toBe('不带选区')
      const result = f.calls[i * 2 + 1]!.findLast((m) => m.role === 'tool')!
      const snapshot = JSON.parse(String(result.content))
      expect(snapshot.source).toBe('request')
      expect(snapshot.elements.map((element: { id: string }) => element.id)).toEqual(selection)
    }
  })

  it.each([true, false])('首条消息只提交一次，旧会话回退=%s，重置后不带旧记录', async (legacy) => {
    const f = await setup(
      legacy
        ? [
            { id: 'a', type: 'user', text: '旧问题', at: 1 },
            { id: 'b', type: 'text', text: '旧答复', at: 2 },
          ]
        : undefined,
    )
    f.chat(() => reply('收到'))
    await f.send('新问题')
    await f.idle()
    const first = f.calls[0]!.slice(1).map((m) => m.content)
    expect(first).toEqual(
      legacy ? ['旧问题', '旧答复', expect.stringContaining('旧会话未保存'), '新问题'] : ['新问题'],
    )
    expect((await f.post('context/reset')).status).toBe(200)
    await f.send('重置后')
    await f.idle()
    expect(f.calls[1]!.slice(1)).toEqual([{ role: 'user', content: '重置后' }])
  })

  it.each([1, 2])('第 %i 次预检尚未结束时停止，不入队且新轮可立即发送', async (stage) => {
    const f = await setup()
    const node = addNode(f.doc, 'plein/image', { params: { prompt: '山' } })
    const canvas = f.read().canvasId
    const { runs } = f.server
    const preview = runs.preview.bind(runs)
    const { inputHash } = await preview(canvas, node, 'local')
    expect(inputHash).toBeTruthy()
    const hold = gate()
    let seen = 0
    const checking = vi.spyOn(runs, 'preview').mockImplementation(async (...args) => {
      const result = await preview(...args)
      if (++seen === stage) await hold.ready
      return result
    })
    f.chat((step, messages) => {
      if (step === 0) return tool('run_node', { id: node, expected_input_hash: inputHash })
      if (stage === 2 && step === 1)
        return tool('await_approval', {
          approval_id: JSON.parse(String(messages.at(-1)!.content)).approval_id,
        })
      return reply('新轮完成')
    })
    try {
      await f.send('按已审阅的输入生成', { approval: 'always' })
      if (stage === 2) {
        const card = await until(() => f.read().items.find((i) => i.type === 'approval'))
        expect((await f.post('approvals/' + card.id, { allow: true })).status).toBe(204)
      }
      await until(() => seen === stage)
      expect((await f.post('stop')).status).toBe(204)
      await until(() => f.read().status === 'idle', 1000)
      expect(f.read().lastTurn).toMatchObject({ state: 'stopped', runs: [] })
      await f.send('继续')
      await f.idle()
    } finally {
      hold.release()
      checking.mockRestore()
    }
    await setImmediate()
    expect(runs.list(canvas).jobs).toHaveLength(0)
    expect(f.read().lastTurn).toMatchObject({ state: 'completed', runs: [] })
    expect(f.read().items.at(-1)).toMatchObject({ type: 'text', text: '新轮完成' })
    expect(
      f.read().items.some((item) => item.type === 'approval' && item.status === 'pending'),
    ).toBe(false)
  })

  it('预检通过后提交同一版输入，任务保留执行前复核的哈希并记在本轮', async () => {
    const f = await setup()
    mockSettings(f.server, {})
    const node = addNode(f.doc, 'plein/image', { params: { prompt: '山' } })
    const { runs } = f.server
    const { inputHash } = await runs.preview(f.read().canvasId, node, 'local')
    expect(inputHash).toBeTruthy()
    f.chat((step) =>
      step === 0 ? tool('run_node', { id: node, expected_input_hash: inputHash }) : reply('完成'),
    )
    await f.send('按已审阅的输入生成')
    await f.idle()
    expect(f.read().lastTurn?.runs).toHaveLength(1)
    const { runId } = f.read().lastTurn!.runs[0]!
    const job = runs.store.get(runId)!
    expect(JSON.parse(job.expect ?? '{}')).toMatchObject({ inputHash })
    expect(job.status).toBe('succeeded')
  })

  it('批次轮询中停止，立即结束等待而不取消已提交的批次', async () => {
    const f = await setup()
    const { runs } = f.server
    const id = 'pending'
    runs.store.insertGroup({
      id,
      canvasId: f.read().canvasId,
      ownerId: 'local',
      frameId: 'frame',
      options: { video: false, force: false },
      targets: ['target'],
    })
    f.chat(() => tool('wait_for_group', { group_id: id }))
    const state = vi.spyOn(runs, 'groupState')
    try {
      await f.send('等待这批任务')
      await until(() => state.mock.calls.length > 0)
      expect((await f.post('stop')).status).toBe(204)
      await setImmediate()
      expect(f.read().lastTurn?.state).toBe('stopped')
      expect(runs.groupState(id, 'local')?.status).toBe('running')
    } finally {
      state.mockRestore()
    }
  })

  it.each(['run_node', 'wait_for_run', 'await_approval'])(
    '停止时退出 %s 等待，新轮可发送，旧任务仍能完成',
    async (waiting) => {
      const f = await setup()
      mockSettings(f.server, {})
      const node = addNode(f.doc, 'plein/image', { params: { prompt: '山' } })
      const gateImage = gate()
      const original = f.server.plugins.call.bind(f.server.plugins)
      let pending = false
      f.server.plugins.call = async (cap, ref, input, opts) => {
        if (cap === 'image.generate') {
          pending = true
          await gateImage.ready
        }
        return original(cap, ref, input, opts)
      }
      const prior =
        waiting === 'wait_for_run'
          ? f.server.runs.start(f.read().canvasId, node, 'local')
          : undefined
      const approve = waiting === 'await_approval'
      f.chat((step, messages) => {
        if (step === 0)
          return prior
            ? tool('wait_for_run', { id: node, run_id: prior })
            : tool('run_node', { id: node })
        if (approve && step === 1)
          return tool('await_approval', {
            approval_id: JSON.parse(String(messages.at(-1)!.content)).approval_id,
          })
        return reply('新轮完成')
      })
      let runId: string
      try {
        await f.send('生成', { approval: approve ? 'always' : 'rules' })
        if (approve) {
          const card = await until(() => f.read().items.find((i) => i.type === 'approval'))
          expect((await f.post('approvals/' + card.id, { allow: true })).status).toBe(204)
        }
        await until(
          () =>
            pending &&
            f
              .read()
              .items.some((i) => i.type === 'tool' && i.name === waiting && i.status === 'running'),
        )
        runId = prior ?? f.read().lastTurn!.runs[0]!.runId
        expect((await f.post('stop')).status).toBe(204)
        await until(() => f.read().status === 'idle', 1000)
        expect(f.read().lastTurn?.state).toBe('stopped')
        await f.send('继续')
        await f.idle()
        expect(f.read().lastTurn).toMatchObject({ state: 'completed', runs: [] })
      } finally {
        gateImage.release()
      }
      expect(await f.server.runs.wait(runId)).toBe('succeeded')
      expect(f.read().items.at(-1)).toMatchObject({ type: 'text', text: '新轮完成' })
      expect(f.calls).toHaveLength(approve ? 3 : 2)
    },
  )

  it('压缩摘要的模型请求也计入本轮请求数', async () => {
    const f = await setup()
    for (const i of [1, 2])
      f.server.db
        .insert(agentTurns)
        .values({
          id: 'past' + i,
          session_id: f.id,
          state: 'completed',
          created_at: i,
          transcript: JSON.stringify([{ role: 'user', content: '旧'.repeat(18000) }]),
        })
        .run()
    f.chat(() => reply('内容'))
    await f.send('继续')
    await f.idle()
    expect(f.calls).toHaveLength(2)
    const row = f.server.db
      .select()
      .from(agentTurns)
      .all()
      .find((r) => r.id === f.read().lastTurn!.id)!
    expect(JSON.parse(row.execution)).toMatchObject({ requests: 2, retries: 0 })
  })
})
