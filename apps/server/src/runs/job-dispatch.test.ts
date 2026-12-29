import {
  addResults,
  connect,
  currentResult,
  SCHEMA_VERSION,
  setParams,
  updateElement,
} from '@plein/doc'
import { ProviderError } from '@plein/plugin-sdk'
import { API } from '@plein/protocol'
import { mockProvider } from '@plein/providers'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { addNode, bootServer, createCanvas, mockSettings, request, until } from '../testing'

afterEach(() => vi.restoreAllMocks())

it.each([false, true])(
  '人工重提沿用原视频模型、提示词和数量，草稿仅影响采用（带预检=%s）',
  async (checked) => {
    const { server } = await bootServer()
    mockSettings(server, {})
    const { id, doc } = await createCanvas(server)
    const node = addNode(doc, 'plein/video', { params: { prompt: '原稿', mode: 'text', count: 1 } })
    vi.spyOn(mockProvider, 'lookup').mockResolvedValue(null)
    const submit = vi
      .spyOn(mockProvider, 'submit')
      .mockRejectedValueOnce(
        new ProviderError('unavailable', '模拟确认丢失', { outcome: 'unknown' }),
      )
    const hash = checked ? (await server.runs.preview(id, node, 'local')).inputHash : undefined
    const response = await request(server, API.nodeRun(id, node), {
      method: 'POST',
      body: JSON.stringify({ expect: hash }),
    })
    expect(response.status).toBe(202)
    const { runId } = (await response.json()) as { runId: string }
    expect(await server.runs.wait(runId)).toBe('failed')
    await until(() => !server.runs.isRunning(id, node))
    const original = server.runs.store.get(runId)!
    expect(server.runs.jobDetail(original).recovery?.state).toBe('submit_unknown')
    setParams(doc, node, {
      prompt: '另一个草稿',
      ...(checked ? { model: 'plein/mock:other' } : {}),
      count: 4,
    })
    server.runs.recoverJob(id, runId, 'local', { action: 'resubmit' })
    expect(await server.runs.wait(runId)).toBe('succeeded')
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[1]![0]).toEqual(submit.mock.calls[0]![0])
    const after = server.runs.store.get(runId)!
    expect(after.input).toBe(original.input)
    expect(JSON.parse(after.frozen!).params).toMatchObject({
      prompt: '原稿',
      model: 'plein/mock:video',
      count: 1,
    })
    expect(server.runs.jobDetail(after).recovery).toMatchObject({
      state: 'stored',
      held: 'input_changed',
    })
    expect(currentResult(doc.get(node)!)).toBeUndefined()
  },
)

it('重提时缺少冻结输入或画布不再可写，完整保留待核查记录', async () => {
  const { server } = await bootServer()
  mockSettings(server, {})
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/image', { params: { prompt: '历史作业' } })
  vi.spyOn(mockProvider, 'lookup').mockResolvedValue(null)
  const submit = vi
    .spyOn(mockProvider, 'submit')
    .mockRejectedValueOnce(new ProviderError('unavailable', '模拟确认丢失', { outcome: 'unknown' }))
  const run = server.runs.start(id, node, 'local')
  expect(await server.runs.wait(run)).toBe('failed')
  await until(() => !server.runs.isRunning(id, node))
  const original = server.runs.store.get(run)!
  server.runs.store.update(run, { frozen: null })
  const retry = () => server.runs.recoverJob(id, run, 'local', { action: 'resubmit' })
  expect(retry).toThrow('冻结输入')
  expect(server.runs.store.get(run)).toEqual({ ...original, frozen: null })
  server.runs.store.update(run, { frozen: original.frozen })
  doc.meta.set('schemaVersion', SCHEMA_VERSION + 1)
  expect(retry).toThrow('只读')
  expect(server.runs.store.get(run)).toEqual(original)
  expect(submit).toHaveBeenCalledTimes(1)
})

it('取消后取回中途失败，重启后继续取回仍保留取消，不重新提交也不自动采用', async () => {
  const first = await bootServer()
  const { server } = first
  mockSettings(server, { latencyMs: 300 })
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/image', { params: { prompt: '晚返回' } })
  vi.spyOn(mockProvider, 'cancel').mockResolvedValue()
  const submit = vi.spyOn(mockProvider, 'submit')
  const run = server.runs.start(id, node, 'local')
  await until(() => server.runs.store.get(run)?.calls.includes('pending'))
  server.runs.cancel(id, node, run)
  expect(await server.runs.wait(run)).toBe('canceled')
  await until(() => !server.runs.isRunning(id, node))
  vi.spyOn(mockProvider, 'poll').mockRejectedValueOnce(
    new ProviderError('unavailable', '轮询中断', { retryable: false }),
  )
  server.runs.recoverJob(id, run, 'local', { action: 'refetch' })
  expect(await server.runs.wait(run)).toBe('failed')
  expect(JSON.parse(server.runs.store.get(run)!.recovery!)).toMatchObject({
    canceledBy: 'user',
    state: 'remote_pending',
  })
  await first.close()
  const { server: next } = await bootServer({ dataDir: first.dataDir })
  next.runs.recoverJob(id, run, 'local', { action: 'refetch' })
  expect(await next.runs.wait(run)).toBe('canceled')
  expect(next.runs.list(id).jobs[0]).toMatchObject({
    canceledBy: 'user',
    recovery: { state: 'stored', held: 'canceled' },
  })
  next.rooms.withDoc(id, (live) => {
    expect(live.get(node)!.results).toHaveLength(1)
    expect(currentResult(live.get(node)!)).toBeUndefined()
  })
  expect(submit).toHaveBeenCalledTimes(1)
})

it.each(['独立镜头', '直连素材', '角色定妆图', '首次生成的角色定妆图'])(
  '写回复核期间系统采用%s，只在实际来源变化时保留为候选',
  async (change) => {
    const { server } = await bootServer()
    mockSettings(server, {})
    const { id, doc } = await createCanvas(server)
    const source = addNode(doc, 'plein/image', { params: { prompt: '其他画面' } })
    const role = change.includes('定妆')
    const target = addNode(doc, 'plein/image', {
      params: { prompt: role ? '@林晚 走进街景' : '街景' },
    })
    if (role) {
      const card = addNode(doc, 'plein/character', { name: '林晚' })
      expect(connect(doc, [source, 'images'], [card, 'references'])).toBeTruthy()
    }
    if (change === '直连素材')
      expect(connect(doc, [source, 'images'], [target, 'references'])).toBeTruthy()
    const publish = (key: string) =>
      addResults(doc, source, [
        {
          id: key,
          runId: 'source-' + key,
          port: 'images',
          at: Date.now(),
          value: { type: 'image', assetId: key.repeat(64) },
        },
      ])
    if (change !== '首次生成的角色定妆图') publish('a')
    const prepare = server.runs.inputs.prepare.bind(server.runs.inputs)
    let writes = 0
    vi.spyOn(server.runs.inputs, 'prepare')
      .mockImplementationOnce(prepare)
      .mockImplementation(async (...args) => {
        const previous = await prepare(...args)
        publish(++writes === 1 ? 'b' : 'c')
        return previous
      })
    const run = server.runs.start(id, target, 'local')
    expect(await server.runs.wait(run)).toBe('succeeded')
    expect(writes).toBeGreaterThan(0)
    expect(doc.get(target)?.results).toHaveLength(1)
    if (change === '独立镜头') expect(currentResult(doc.get(target)!)?.runId).toBe(run)
    else {
      expect(currentResult(doc.get(target)!)).toBeUndefined()
      expect(server.runs.jobDetail(server.runs.store.get(run)!).recovery?.held).toBe(
        'input_changed',
      )
    }
  },
)

it.each(['提示词', '连线', '位置'])(
  '异步写回复核期间更改%s，只有实际输入变化才阻止采用',
  async (change) => {
    const { server } = await bootServer()
    mockSettings(server, {})
    const { id, doc } = await createCanvas(server)
    const node = addNode(doc, 'plein/image', { params: { prompt: '原始画面' } })
    const text = addNode(doc, 'plein/text', { params: { text: '上游内容' } })
    const prepare = server.runs.inputs.prepare.bind(server.runs.inputs)
    const checks = vi
      .spyOn(server.runs.inputs, 'prepare')
      .mockImplementationOnce(prepare)
      .mockImplementationOnce(async (...args) => {
        const previous = await prepare(...args)
        if (change === '提示词') setParams(doc, node, { prompt: '已改' })
        if (change === '连线') connect(doc, [text, 'text'], [node, 'prompt'])
        if (change === '位置') updateElement(doc, node, { x: 400 })
        return previous
      })
    const run = server.runs.start(id, node, 'local')
    expect(await server.runs.wait(run)).toBe('succeeded')
    expect(checks.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(doc.get(node)!.results).toHaveLength(1)
    if (change === '位置') {
      expect(currentResult(doc.get(node)!)?.runId).toBe(run)
    } else {
      expect(currentResult(doc.get(node)!)).toBeUndefined()
      expect(server.runs.list(id).jobs[0]?.recovery).toMatchObject({
        state: 'stored',
        held: 'input_changed',
      })
    }
  },
)

it('更高文档版本不受理生成和批次，不创建任务', async () => {
  const { server } = await bootServer()
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/image', { params: { prompt: '只读' } })
  const submit = vi.spyOn(mockProvider, 'submit')
  doc.meta.set('schemaVersion', SCHEMA_VERSION + 1)
  const response = await request(server, API.nodeRun(id, node), { method: 'POST', body: '{}' })
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ message: expect.stringContaining('只读') })
  expect(() => server.runs.runFlow(id, node, 'local', { scope: 'upstream', force: true })).toThrow(
    '只读',
  )
  expect(() => server.runs.runBatch(id, node, [node], 'local')).toThrow('只读')
  expect(() => server.runs.runImpact(id, 'local', { nodes: [node], force: true })).toThrow('只读')
  expect(server.runs.list(id)).toEqual({ jobs: [], groups: [] })
  expect(submit).not.toHaveBeenCalled()
  expect(doc.get(node)?.run).toBeUndefined()
})

it('进入执行器后、平台调用前文档升级，提交记录与请求均为零', async () => {
  const { server } = await bootServer()
  mockSettings(server, {})
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/image', { params: { prompt: '等待平台限流' } })
  const submit = vi.spyOn(mockProvider, 'submit')
  const execute = server.plugins.runNode.bind(server.plugins)
  vi.spyOn(server.plugins, 'runNode').mockImplementationOnce((args) => {
    doc.meta.set('schemaVersion', SCHEMA_VERSION + 1)
    return execute(args)
  })
  const run = server.runs.start(id, node, 'local')
  expect(await server.runs.wait(run)).toBe('failed')
  expect(server.runs.store.get(run)?.call_history).toBe('[]')
  expect(submit).not.toHaveBeenCalled()
})

it('升级前已受理的产物只留在作业记录，排队项不再提交，文档保持不变', async () => {
  const { server } = await bootServer({ env: { PLEIN_MAX_JOBS: '1' } })
  mockSettings(server, { latencyMs: 250 })
  const { id, doc } = await createCanvas(server)
  const active = addNode(doc, 'plein/image', { params: { prompt: '在途' } })
  const queued = addNode(doc, 'plein/image', { params: { prompt: '候补' } })
  const submit = vi.spyOn(mockProvider, 'submit')
  const a = server.runs.start(id, active, 'local')
  const b = server.runs.start(id, queued, 'local')
  await until(() => server.runs.store.get(a)?.calls.includes('pending'))
  expect(server.runs.store.get(b)?.status).toBe('queued')
  doc.meta.set('schemaVersion', SCHEMA_VERSION + 1)
  const snapshot = doc.ydoc.toJSON()
  expect(await server.runs.wait(a)).toBe('succeeded')
  expect(await server.runs.wait(b)).toBe('failed')
  expect(submit).toHaveBeenCalledTimes(1)
  expect(server.runs.jobDetail(server.runs.store.get(a)!).recovery).toMatchObject({
    state: 'stored',
    assets: [expect.any(String)],
    note: expect.stringContaining('只读'),
  })
  expect(server.runs.store.get(b)?.error).toContain('只读')
  expect(doc.ydoc.toJSON()).toEqual(snapshot)
})
