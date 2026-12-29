import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expandPluginTemplate } from '@plein/capabilities'
import { createElement, currentResult, importElements } from '@plein/doc'
import { PluginManifest, type TemplateDefinition } from '@plein/plugin-sdk'
import { build } from 'vite-plus/pack'
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vite-plus/test'
import { bootServer, createCanvas, tempDir, until } from '../testing'
import { ExternalPlugins } from './external'
import { PluginProcess } from './process'
import type { CallJournal, CallRecord } from './provider-protocol'
import { catalogOf } from './routes'

let entry: string
beforeAll(async () => {
  const outDir = tempDir('plein-sdk-')
  await build({
    config: false,
    cwd: import.meta.dirname,
    entry: { server: join(import.meta.dirname, 'fixtures/local-plugin.ts') },
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outDir,
    clean: false,
    dts: false,
    deps: { alwaysBundle: () => true },
    logLevel: 'warn',
  })
  entry = join(outDir, 'server.mjs')
}, 30_000)

afterEach(() => vi.restoreAllMocks())

const processes = (contexts: unknown[]) =>
  contexts.filter((ctx): ctx is PluginProcess => ctx instanceof PluginProcess)

const template = (id: string, type: string): TemplateDefinition => ({
  id,
  title: id,
  nodes: [{ key: 't', type, version: 1, x: 0, y: 0 }],
  edges: [],
})

function plugin(
  dir: string,
  {
    id = 'acme/tools',
    version = '1.0.0',
    concurrency = 4,
    nodes = ['acme/echo@1', 'acme/echo@2'],
    providers = ['acme/demo'],
    templates = [template('acme/old', 'acme/echo')],
  } = {},
) {
  mkdirSync(dir, { recursive: true })
  const manifest = PluginManifest.parse({
    id,
    version,
    name: id,
    engines: { plein: '^0.1.0' },
    main: { server: 'server.mjs' },
    contributes: { nodes, providers, templates: templates.map((t) => t.id) },
  })
  writeFileSync(join(dir, 'plein-plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'options.json'), JSON.stringify({ templates, concurrency }))
  copyFileSync(entry, join(dir, 'server.mjs'))
  return manifest
}

async function setup() {
  const { server, dataDir } = await bootServer({ mock: false })
  const root = join(dataDir, 'local')
  const state = join(dataDir, 'state.json')
  const host = server.plugins
  const open = () => {
    const ext = new ExternalPlugins(host, root, state)
    onTestFinished(() => ext.close())
    return ext
  }
  const dir = join(root, 'demo')
  const { id } = plugin(dir)
  const ext = open()
  ext.scan()
  host.configs.update('acme/demo', { enabled: true })
  return { server, host, ext, open, root, dir, state, id }
}

it('重启后复用子进程回调序号，旧回复不串入新请求；预取消不启动进程', async () => {
  const dir = tempDir('plein-child-')
  const proc = new PluginProcess(plugin(dir).id, dir, join(dir, 'server.mjs'), () => {})
  onTestFinished(() => proc.close())
  const execute = (text: string, handler?: () => Promise<unknown>, signal?: AbortSignal) =>
    proc.request(
      'execute',
      { node: 'acme/echo@1', params: { text }, inputs: {}, models: {} },
      { handler, signal, timeoutMs: 5000 },
    )
  const ignore = vi.fn(async () => undefined)
  await expect(execute('callback', ignore, AbortSignal.abort())).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(proc.running).toBe(false)
  const replies: Array<(value: unknown) => void> = []
  const respond = () =>
    new Promise((resolve) => {
      replies.push(resolve)
    })
  const old = expect(execute('callback', respond)).rejects.toThrow('插件进程退出')
  await until(() => replies.length === 1)
  await expect(execute('exit')).rejects.toThrow('插件进程退出')
  await old
  const current = execute('callback', respond)
  await until(() => replies.length === 2)
  await expect(execute('callback', ignore, AbortSignal.abort())).rejects.toMatchObject({
    name: 'AbortError',
  })
  replies[0]!({ assets: [], outputs: [{ type: 'text', text: 'old' }] })
  await execute('barrier')
  replies[1]!({ assets: [], outputs: [{ type: 'text', text: 'current' }] })
  expect(await current).toEqual({ text: [{ type: 'text', text: 'current' }] })
  expect(ignore).not.toHaveBeenCalled()
})

it('扫描保留启动实例，停用和重新加载使旧启动失效，进程及设置与注册表一致', async () => {
  const { host, ext, state, id } = await setup()
  const requests = vi.spyOn(PluginProcess.prototype, 'request')
  const first = ext.setEnabled(id, true)
  ext.scan()
  await ext.setEnabled(id, false)
  await first
  expect(ext.list()).toMatchObject([{ id, enabled: false, status: 'disabled' }])
  expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ enabled: [] })
  expect(host.registry.providers.has('acme/demo')).toBe(false)
  expect(processes(requests.mock.contexts)[0]?.running).toBe(false)
  const second = ext.setEnabled(id, true)
  ext.scan()
  expect(await second).toMatchObject({ enabled: true, status: 'active' })
  expect(host.registry.providers.has('acme/demo')).toBe(true)
  const reload = ext.reload(id)
  expect(await ext.reload(id)).toMatchObject({ status: 'active' })
  await reload
  expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ enabled: [id] })
  expect(processes(requests.mock.contexts).filter((p) => p.running)).toHaveLength(1)
  ext.close()
  expect(processes(requests.mock.contexts).every((p) => !p.running)).toBe(true)
  expect(host.registry.plugin(id)).toBeUndefined()
})

it('进入提交阶段时取消，不写入提交日志或向子进程发送平台调用', async () => {
  const { host, ext, id } = await setup()
  expect(await ext.setEnabled(id, true)).toMatchObject({ status: 'active' })
  const ctrl = new AbortController()
  const requests = vi.spyOn(PluginProcess.prototype, 'request')
  const set = vi.fn()
  await expect(
    host.call(
      'text.chat',
      'acme/demo:chat',
      { messages: [] },
      {
        ownerId: 'local',
        signal: ctrl.signal,
        onStage: ({ phase }) => {
          if (phase === 'submitting') ctrl.abort()
        },
        journal: { key: 'a', store: { id: 'job', get: () => undefined, set, delete: vi.fn() } },
      },
    ),
  ).rejects.toMatchObject({ code: 'cancelled' })
  expect(requests).not.toHaveBeenCalled()
  expect(set).not.toHaveBeenCalled()
})

it('停用中断待轮询调用；再次启用时只查询原远端任务，旧代理无法复活', async () => {
  const { host, ext, id } = await setup()
  const requests = vi.spyOn(PluginProcess.prototype, 'request')
  expect(await ext.setEnabled(id, true)).toMatchObject({ status: 'active' })
  const proc = processes(requests.mock.contexts)[0]!
  let record: CallRecord | undefined
  const store: CallJournal = {
    id: 'job',
    get: () => record,
    set: (_, value) => {
      record = value
    },
    delete: () => {
      record = undefined
    },
  }
  const call = () =>
    host.call(
      'text.chat',
      'acme/demo:chat',
      { messages: [] },
      { ownerId: 'local', journal: { store, key: 'one' } },
    )
  const waiting = expect(call()).rejects.toMatchObject({
    code: 'unavailable',
    message: expect.stringContaining('停用'),
  })
  await until(() => record?.state === 'pending')
  await ext.setEnabled(id, false)
  await waiting
  expect(record).toMatchObject({ state: 'pending', remoteId: 'accepted-once' })
  await expect(proc.request('describe', null)).rejects.toThrow('停用')
  expect(proc.running).toBe(false)
  expect(await ext.setEnabled(id, true)).toMatchObject({ status: 'active' })
  expect(await call()).toMatchObject({ outputs: [{ text: 'accepted-once' }] })
  expect(
    requests.mock.calls.flatMap(([method, args]) =>
      method === 'provider' ? [(args as { op: string }).op] : [],
    ),
  ).toEqual(['submit', 'poll'])
  expect(record).toMatchObject({ state: 'done', remoteId: 'accepted-once' })
})

it('平台可选的远端目录、别名、默认模型与音色方法经 SDK 子进程执行', async () => {
  const { host, ext, id } = await setup()
  expect(await ext.setEnabled(id, true)).toMatchObject({ status: 'active' })
  expect(host.defaultModel('text.chat')).toBe('acme/demo:preferred')
  expect(await host.refreshRemoteModels('acme/demo', 'local')).toMatchObject({ status: 'fresh' })
  expect(
    host.compareModels('acme/demo', host.registry.providers.get('acme/demo')!.def.models),
  ).toMatchObject({
    models: [{ remote: 'unlisted' }, { remote: 'available' }],
    unmatched: ['extra'],
  })
  expect(host.voiceClone('acme/demo')?.hint).toBe('复刻样本')
  expect(
    await host.cloneVoice('acme/demo', 'local', {
      voiceId: 'v',
      sample: { assetId: 'a', kind: 'audio' },
    }),
  ).toEqual({ status: 'training', voiceId: 'v' })
  expect(await host.voiceStatus('acme/demo', 'local', 'v')).toEqual({
    status: 'ready',
    voiceId: 'v',
  })
  expect(
    await host.designVoice('acme/demo', 'local', {
      voiceId: 'design',
      prompt: 'hello',
      previewText: 'ok',
    }),
  ).toEqual({ status: 'ready', voiceId: 'design' })
})

it('热重载后缩小和放宽并发限制均更新同一平台的调度', async () => {
  const { host, ext, id, dir } = await setup()
  expect(await ext.setEnabled(id, true)).toMatchObject({ status: 'active' })
  const measure = async () => {
    let active = 0,
      peak = 0
    const def = host.registry.providers.get('acme/demo')!.def
    vi.spyOn(def, 'submit').mockImplementation(async () => {
      peak = Math.max(peak, ++active)
      await new Promise<void>((resolve) => setImmediate(resolve))
      active--
      return { state: 'succeeded', outputs: [] }
    })
    await Promise.all(
      Array.from({ length: 3 }, () =>
        host.call('text.chat', 'acme/demo:chat', { messages: [] }, { ownerId: 'local' }),
      ),
    )
    return peak
  }
  expect(await measure()).toBe(3)
  for (const concurrency of [1, 2]) {
    plugin(dir, { version: `1.0.${concurrency}`, concurrency })
    expect(await ext.reload(id)).toMatchObject({ status: 'active' })
    expect(await measure()).toBe(concurrency)
  }
})

it('旧模板和旧画布使用同装的精确版本；升级本机执行器后整组重算一次', async () => {
  const { server, host, ext, dir, id } = await setup()
  expect(await ext.setEnabled(id, true)).toMatchObject({ status: 'active' })
  const catalog = catalogOf(host)
  const old = catalog.templates.find((t) => t.id === 'acme/old')!
  const data = expandPluginTemplate(catalog, old)
  expect(data.elements.find((el) => el.kind === 'node')).toMatchObject({
    nodeVersion: 1,
    params: { text: 'v1' },
  })
  const { id: canvas, doc } = await createCanvas(server)
  const legacy = createElement(doc, {
    kind: 'node',
    nodeType: 'acme/echo',
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    params: { text: 'legacy' },
    ports: { inputs: [], outputs: [{ id: 'text', type: 'text', label: '文本' }] },
  })
  const job = server.runs.start(canvas, legacy, 'local')
  expect(await server.runs.wait(job)).toBe('succeeded')
  expect(currentResult(doc.get(legacy)!)?.value).toMatchObject({ text: '1.0.0/1/legacy' })
  const [frame] = importElements(doc, data)
  const node = doc.descendants(frame!)[0]!
  const run = async () => {
    const { groupId } = server.runs.runFlow(canvas, node.id, 'local', {
      scope: 'upstream',
      force: false,
    })
    return JSON.parse(await until(() => server.runs.store.group(groupId)?.summary))
  }
  expect(await run()).toMatchObject({ succeeded: 1, cached: 0 })
  expect(currentResult(doc.get(node.id)!)?.value).toMatchObject({ text: '1.0.0/1/v1' })
  expect(await host.runNode({ type: 'acme/echo', version: 2, ownerId: 'local' })).toMatchObject({
    text: [{ text: '1.0.0/2/v2' }],
  })
  expect(await run()).toMatchObject({ cached: 1 })
  plugin(dir, { version: '1.0.1' })
  expect(await ext.reload(id)).toMatchObject({ status: 'active' })
  expect(await run()).toMatchObject({ succeeded: 1, cached: 0 })
  expect(currentResult(doc.get(node.id)!)?.value).toMatchObject({ text: '1.0.1/1/v1' })
  expect(await run()).toMatchObject({ cached: 1 })
})

it.each(['before', 'after'])('跨插件模板 %s 节点提供方被扫描，重启后均可加载', async (order) => {
  const { ext, host, root, open, id } = await setup()
  const other = plugin(join(root, order === 'before' ? 'aaa' : 'zzz'), {
    id: 'tools/templates',
    nodes: [],
    providers: [],
    templates: [template('tools/test', 'acme/echo')],
  })
  ext.scan()
  await ext.setEnabled(id, true)
  expect(await ext.setEnabled(other.id, true)).toMatchObject({ status: 'active' })
  ext.close()
  const restarted = open()
  await restarted.init()
  expect(restarted.list().map((p) => p.status)).toEqual(['active', 'active'])
  expect(host.registry.templates.has('tools/test')).toBe(true)
})

it('模板依赖循环不会重复拉起子进程或留下单边注册', async () => {
  const { open, host, root, dir, state } = await setup()
  plugin(dir, { templates: [template('acme/old', 'tools/text')] })
  plugin(join(root, 'second'), {
    id: 'tools/demo',
    nodes: ['tools/text@1'],
    providers: [],
    templates: [template('tools/one', 'acme/echo')],
  })
  writeFileSync(state, JSON.stringify({ enabled: ['acme/tools', 'tools/demo'] }))
  const requests = vi.spyOn(PluginProcess.prototype, 'request')
  const restarted = open()
  await restarted.init()
  expect(restarted.list().every((p) => p.status === 'error' && p.error?.includes('循环'))).toBe(
    true,
  )
  expect(requests).toHaveBeenCalledTimes(2)
  expect(processes(requests.mock.contexts).every((p) => !p.running)).toBe(true)
  expect(host.registry.providers.has('acme/demo')).toBe(false)
})
