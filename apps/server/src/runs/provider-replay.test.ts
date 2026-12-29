import { currentResult, setParams } from '@plein/doc'
import { nodeKey, ProviderError } from '@plein/plugin-sdk'
import { mockProvider } from '@plein/providers'
import type { RecoverJobOptions } from '@plein/protocol'
import { afterEach, expect, it, onTestFinished, vi } from 'vite-plus/test'
import { addNode, bootServer, createCanvas, mockSettings, request, until } from '../testing'
import { parseCalls } from './recovery'

afterEach(() => vi.restoreAllMocks())

/** 平台受理后丢失回复，模拟没有按幂等键反查的真实平台。 */
async function videoJob(outcomes: Array<'ok' | 'rejected' | 'unknown' | 'pending'>) {
  const { server, close, dataDir } = await bootServer()
  mockSettings(server, { latencyMs: 10 })
  const { submit, poll, lookup } = mockProvider
  mockProvider.lookup = undefined
  onTestFinished(() => {
    mockProvider.lookup = lookup
  })
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/video', {
    params: { prompt: '水流', mode: 'text', count: outcomes.length },
  })
  const ids: string[] = []
  const interrupt = new Set<string>()
  let cursor = 0
  const spy = vi.spyOn(mockProvider, 'submit').mockImplementation(async (req, ctx) => {
    const i = cursor++
    if (outcomes[i] === 'rejected')
      throw new ProviderError('invalid_input', '拒绝提交', { retryable: false })
    const result = await submit(req, ctx)
    if (result.state !== 'pending') throw new Error('需要异步模拟平台')
    ids[i] = result.remoteId
    if (outcomes[i] === 'unknown')
      throw new ProviderError('unavailable', '响应丢失', { outcome: 'unknown' })
    if (outcomes[i] === 'pending') interrupt.add(result.remoteId)
    return result
  })
  const queried = vi.spyOn(mockProvider, 'poll').mockImplementation(async (remote, ctx) => {
    if (interrupt.delete(remote))
      throw new ProviderError('unavailable', '轮询中断', { retryable: false })
    return poll!(remote, ctx)
  })
  const run = server.runs.start(id, node, 'local')
  const wait = async () => {
    const status = await server.runs.wait(run)
    await until(() => !server.runs.isRunning(id, node))
    return status
  }
  await wait()
  const recover = async (body: RecoverJobOptions) =>
    (
      await request(server, `/api/canvases/${id}/jobs/${run}/recover`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).status
  const info = () => server.runs.list(id).jobs.find((job) => job.id === run)!
  return { server, close, dataDir, id, doc, node, run, spy, queried, ids, wait, recover, info }
}

it.each(['refetch', 'attach'] as const)('%s 不会补交明确拒绝的另一条视频', async (action) => {
  const f = await videoJob([action === 'refetch' ? 'pending' : 'unknown', 'rejected'])
  expect(f.info().status).toBe('failed')
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(await f.recover(action === 'attach' ? { action, remoteId: f.ids[0]! } : { action })).toBe(
    200,
  )
  expect(await f.wait()).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(f.doc.get(f.node)?.results).toHaveLength(1)
  expect(f.info().recovery?.remoteId).toBe(f.ids[0])
})

it.each(['拒绝提交', '远端失败', '远端取消', '旧任务无历史', '仍在等名额'])(
  '普通双视频运行中连续重启，只续查原回执和首次提交尚未发出的条目（%s）',
  async (scenario) => {
    const waiting = scenario === '仍在等名额'
    if (waiting) {
      const limits = mockProvider.limits
      Object.assign(mockProvider, { limits: { concurrency: 1 } })
      onTestFinished(() => {
        Object.assign(mockProvider, { limits })
      })
    }
    const first = await bootServer()
    mockSettings(first.server, { latencyMs: 10 })
    const { id, doc } = await createCanvas(first.server)
    const node = addNode(doc, 'plein/video', { params: { prompt: '江面', mode: 'text', count: 2 } })
    const { submit, poll } = mockProvider
    const ids: string[] = []
    let started = 0
    const spy = vi.spyOn(mockProvider, 'submit').mockImplementation(async (req, ctx) => {
      const index = started++
      if (index === 1 && (scenario === '拒绝提交' || scenario === '旧任务无历史'))
        throw new ProviderError('invalid_input', '拒绝提交', { retryable: false })
      const response = await submit(req, ctx)
      if (response.state !== 'pending') throw new Error('需要异步模拟平台')
      ids[index] = response.remoteId
      return response
    })
    let firstPolls = 0
    vi.spyOn(mockProvider, 'poll').mockImplementation(async (remote, ctx) => {
      if (remote === ids[0] && ++firstPolls <= 2) return { state: 'pending', pollAfterMs: 60_000 }
      if (remote === ids[1] && !waiting)
        return {
          state: 'failed',
          error: {
            code: scenario === '远端取消' ? 'cancelled' : 'invalid_input',
            message: scenario,
            retryable: false,
          },
        }
      return poll!(remote, ctx)
    })
    const run = first.server.runs.start(id, node, 'local')
    await until(
      () =>
        firstPolls === 1 &&
        started === (waiting ? 1 : 2) &&
        parseCalls(first.server.runs.store.get(run)?.calls).length === 1,
    )
    // 独立提交清单应能承受审计历史丢失；升级前没有清单时也只能续查已知任务。
    first.server.db.$client.prepare("UPDATE jobs SET call_history = '[]' WHERE id = ?").run(run)
    if (scenario === '旧任务无历史') first.server.runs.store.update(run, { recovery: null })
    await first.close()
    const second = await bootServer({ dataDir: first.dataDir })
    await until(() => firstPolls === 2)
    expect(spy).toHaveBeenCalledTimes(waiting ? 1 : 2)
    await second.close()
    const { server } = await bootServer({ dataDir: first.dataDir })
    expect(await server.runs.wait(run)).toBe('succeeded')
    expect(spy).toHaveBeenCalledTimes(2)
    const calls = parseCalls(server.runs.store.get(run)?.calls)
    expect(calls.map((call) => call.state)).toEqual(waiting ? ['done', 'done'] : ['done'])
    expect(calls[0]).toMatchObject({ remoteId: ids[0] })
  },
)

it('明确限流的提交仍可重试，不重复提交同批被明确拒绝的条目', async () => {
  const { server } = await bootServer()
  mockSettings(server, { latencyMs: 0 })
  Object.assign(server.runs, { retryDelays: [10] })
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/video', { params: { prompt: '江面', mode: 'text', count: 2 } })
  const submit = vi
    .spyOn(mockProvider, 'submit')
    .mockRejectedValueOnce(new ProviderError('rate_limit', '限流'))
    .mockRejectedValueOnce(new ProviderError('invalid_input', '明确拒绝', { retryable: false }))
  const run = server.runs.start(id, node, 'local')
  expect(await server.runs.wait(run)).toBe('succeeded')
  expect(submit).toHaveBeenCalledTimes(3)
  expect(submit.mock.calls[2]![1].idempotencyKey).toBe(submit.mock.calls[0]![1].idempotencyKey)
  expect(doc.get(node)?.results?.map((r) => r.outputGroup)).toEqual(['0'])
})

it('唯一一条被限流时保留重试前的输入复核', async () => {
  const { server } = await bootServer()
  mockSettings(server, {})
  Object.assign(server.runs, { retryDelays: [10] })
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/video', { params: { prompt: '原稿', mode: 'text', count: 1 } })
  const submit = vi.spyOn(mockProvider, 'submit').mockImplementationOnce(async () => {
    setParams(doc, node, { prompt: '新稿' })
    throw new ProviderError('rate_limit', '限流')
  })
  const input = await server.runs.preview(id, node, 'local')
  const run = server.runs.start(id, node, 'local', undefined, { inputHash: input.inputHash! })
  expect(await server.runs.wait(run)).toBe('failed')
  expect(server.runs.jobDetail(server.runs.store.get(run)!).recovery?.state).toBe('review')
  expect(submit).toHaveBeenCalledTimes(1)
})

it('平台终态不再自动提交，保留原失败原因并允许用户发起新作业', async () => {
  const { server } = await bootServer()
  mockSettings(server, { latencyMs: 10 })
  Object.assign(server.runs, { retryDelays: [10] })
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/video', { params: { prompt: '江面', mode: 'text', count: 1 } })
  const submit = vi.spyOn(mockProvider, 'submit')
  vi.spyOn(mockProvider, 'poll').mockResolvedValueOnce({
    state: 'failed',
    error: { code: 'unavailable', message: '远端明确失败', retryable: true },
  })
  const run = server.runs.start(id, node, 'local')
  expect(await server.runs.wait(run)).toBe('failed')
  expect(server.runs.store.get(run)?.error).toContain('远端明确失败')
  expect(submit).toHaveBeenCalledTimes(1)
  await until(() => !server.runs.isRunning(id, node))
  expect(await server.runs.wait(server.runs.start(id, node, 'local'))).toBe('succeeded')
  expect(submit).toHaveBeenCalledTimes(2)
})

it('确认重提后、尚未提交时重启，仍只重提批准的那一条', async () => {
  const f = await videoJob(['rejected', 'unknown'])
  const chosen = f.info().recovery!.calls![0]!
  const launch = vi
    .spyOn(f.server.plugins, 'runNode')
    .mockImplementationOnce(async ({ signal }) => {
      await new Promise<void>((done) =>
        signal!.addEventListener('abort', () => done(), { once: true }),
      )
      throw signal!.reason
    })
  expect(await f.recover({ action: 'resubmit', callKey: chosen.callKey })).toBe(200)
  await until(() => launch.mock.calls.length === 1)
  await f.close()
  const { server } = await bootServer({ dataDir: f.dataDir })
  expect(await server.runs.wait(f.run)).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(3)
  expect(f.spy.mock.calls[2]![1].idempotencyKey).toBe(f.spy.mock.calls[1]![1].idempotencyKey)
})

it('取回中重启服务仍只续查选中的原任务', async () => {
  const f = await videoJob(['pending', 'rejected'])
  f.queried.mockClear().mockResolvedValueOnce({ state: 'pending', pollAfterMs: 60_000 })
  expect(await f.recover({ action: 'refetch' })).toBe(200)
  await until(() => f.queried.mock.calls.length > 0)
  await f.close()
  const { server } = await bootServer({ dataDir: f.dataDir })
  expect(await server.runs.wait(f.run)).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(f.queried.mock.calls.map(([id]) => id)).toEqual([f.ids[0], f.ids[0]])
})

it('一条出片一条未知，已采用的候选保留，挂回第二条前不能发起新作业', async () => {
  const f = await videoJob(['ok', 'unknown'])
  const first = currentResult(f.doc.get(f.node)!)!
  expect(first.generationOrigin?.resultId).toBe(first.id)
  expect(f.info().status).toBe('succeeded')
  expect(f.info().recovery).toMatchObject({
    state: 'submit_unknown',
    attachable: true,
    calls: [{ position: 2 }],
  })
  expect(f.info().recovery?.remoteId).toBeUndefined()
  expect(() => f.server.runs.start(f.id, f.node, 'local')).toThrow('原任务尚待核查')
  expect(await f.recover({ action: 'attach', remoteId: f.ids[0]! })).toBe(400)
  expect(await f.recover({ action: 'attach', remoteId: f.ids[1]! })).toBe(200)
  expect(await f.wait()).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(2)
  const node = f.doc.get(f.node)!
  expect(currentResult(node)?.id).toBe(first.id)
  expect(node.results?.map((r) => r.outputGroup).sort()).toEqual(['0', '1'])
  for (const candidate of node.results!)
    expect(candidate.generationOrigin?.resultId).toBe(candidate.id)
  expect(f.info().recovery?.state).toBe('adopted')
})

it('已出片一条后只续查待取回项，同批已采用的结果不重复添加', async () => {
  const f = await videoJob(['ok', 'pending'])
  const first = currentResult(f.doc.get(f.node)!)!
  const item = f.info().recovery!.calls![0]!
  expect(item).toMatchObject({
    position: 2,
    state: 'remote_pending',
    remoteId: f.ids[1],
    refetchable: true,
  })
  f.queried.mockClear()
  expect(await f.recover({ action: 'refetch', callKey: item.callKey })).toBe(200)
  expect(await f.wait()).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(new Set(f.queried.mock.calls.map(([id]) => id))).toEqual(new Set([f.ids[1]]))
  expect(f.doc.get(f.node)?.results).toHaveLength(2)
  expect(currentResult(f.doc.get(f.node)!)?.id).toBe(first.id)
})

it('按条标记已处理时，另一条提交仍须核查', async () => {
  const f = await videoJob(['unknown', 'pending'])
  const [first, second] = f.info().recovery!.calls!
  expect(await f.recover({ action: 'dismiss', callKey: first!.callKey })).toBe(200)
  expect(f.info().recovery?.calls).toEqual([second])
  expect(() => f.server.runs.start(f.id, f.node, 'local')).toThrow('原任务尚待核查')
  expect(await f.recover({ action: 'attach', callKey: first!.callKey, remoteId: f.ids[0]! })).toBe(
    400,
  )
  expect(await f.recover({ action: 'refetch', callKey: second!.callKey })).toBe(200)
  expect(await f.wait()).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(f.info().recovery?.state).toBe('adopted')
})

it('两个未知提交可按原序号逆序挂回，历史只关联选中的任务 ID', async () => {
  const f = await videoJob(['unknown', 'unknown'])
  const [first, second] = f.info().recovery!.calls!
  const attach = (i: number, callKey: string) =>
    f.recover({
      action: 'attach',
      callKey,
      remoteId: f.ids[i]!,
    })
  expect(await attach(1, second!.callKey)).toBe(200)
  expect(await f.wait()).toBe('succeeded')
  expect(f.info().recovery?.calls?.map((c) => c.position)).toEqual([1])
  expect(await attach(1, second!.callKey)).toBe(400)
  expect(await attach(0, first!.callKey)).toBe(200)
  expect(await f.wait()).toBe('succeeded')
  expect(f.doc.get(f.node)?.results).toHaveLength(2)
  expect(f.spy).toHaveBeenCalledTimes(2)
  expect(
    f
      .info()
      .submissionHistory?.filter((e) => e.kind === 'manual_attach')
      .map((e) => [e.callKey, e.remoteId]),
  ).toEqual([
    [second!.callKey, f.ids[1]],
    [first!.callKey, f.ids[0]],
  ])
})

it('只重提被确认的未受理项，保留同批另一项的核查入口', async () => {
  const f = await videoJob(['unknown', 'unknown', 'rejected'])
  const [first, second] = f.info().recovery!.calls!
  expect(await f.recover({ action: 'resubmit', callKey: second!.callKey })).toBe(200)
  expect(await f.wait()).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(4)
  expect(f.info().recovery?.calls?.map((c) => c.callKey)).toEqual([first!.callKey])
  expect(await f.recover({ action: 'dismiss', callKey: first!.callKey })).toBe(200)
  expect(f.info().recovery?.dismissed).toBe(true)
})

it('替换同版本执行器并改变请求前缀，单次异步作业仍只查询原 ID', async () => {
  const f = await videoJob(['pending'])
  const registry = f.server.plugins.registry
  const key = nodeKey('plein/video', registry.latestNode('plein/video')!.def.version)
  const prev = registry.executors.get(key)!
  registry.executors.set(key, {
    ...prev,
    def: {
      ...prev.def,
      run: (ctx) =>
        prev.def.run({ ...ctx, params: { ...ctx.params, prompt: '新前缀' + ctx.params.prompt } }),
    },
  })
  expect(await f.recover({ action: 'refetch' })).toBe(200)
  expect(await f.wait()).toBe('succeeded')
  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(new Set(f.queried.mock.calls.map(([id]) => id))).toEqual(new Set([f.ids[0]]))
  expect(parseCalls(f.server.runs.store.get(f.run)!.calls)).toMatchObject([
    { state: 'done', remoteId: f.ids[0] },
  ])
})

it('插件替换执行模型后停止取回，保留原 ID 且不向新模型发起请求', async () => {
  const f = await videoJob(['pending'])
  const registry = f.server.plugins.registry
  const key = nodeKey('plein/video', registry.latestNode('plein/video')!.def.version)
  const prev = registry.executors.get(key)!
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('不应请求其他平台'))
  f.server.plugins.configs.update('minimax/api', {
    enabled: true,
    secrets: { MINIMAX_API_KEY: 'test' },
  })
  registry.executors.set(key, {
    ...prev,
    def: {
      ...prev.def,
      run: (ctx) =>
        prev.def.run({ ...ctx, params: { ...ctx.params, model: 'minimax/api:MiniMax-H3' } }),
    },
  })
  expect(await f.recover({ action: 'refetch' })).toBe(200)
  expect(await f.wait()).toBe('failed')
  expect(f.info().recovery).toMatchObject({ state: 'remote_pending', remoteId: f.ids[0] })
  expect(f.spy).toHaveBeenCalledTimes(1)
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['plein/llm', 'MiniMax-M4', false],
  ['plein/video', 'MiniMax-H3', true],
] as const)('MiniMax 挂回能力按模型区分：%s %s', async (type, model, attachable) => {
  const { server } = await bootServer()
  server.plugins.configs.update('minimax/api', {
    enabled: true,
    secrets: { MINIMAX_API_KEY: 'test' },
  })
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('模拟中断'))
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, type, { params: { model: 'minimax/api:' + model, prompt: '水流' } })
  const run = server.runs.start(id, node, 'local')
  expect(await server.runs.wait(run)).toBe('failed')
  await until(() => !server.runs.isRunning(id, node))
  expect(server.runs.list(id).jobs[0]!.recovery).toMatchObject({
    state: 'submit_unknown',
    attachable,
  })
  if (!attachable) {
    const before = server.runs.store.get(run)
    expect(() =>
      server.runs.recoverJob(id, run, 'local', { action: 'attach', remoteId: 'video' }),
    ).toThrow('不支持按任务 ID 查询')
    expect(server.runs.store.get(run)).toEqual(before)
    expect(fetch).toHaveBeenCalledTimes(1)
  }
})
