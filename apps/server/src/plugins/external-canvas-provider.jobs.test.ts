import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { connect, createElement, deleteElements, setParam, updateElement } from '@plein/doc'
import { modelRef } from '@plein/plugin-sdk'
import { API, type ExternalPreview, type ExternalRow } from '@plein/protocol'
import { runCli } from '../external-canvas/cli'
import { linkStore } from '../external-canvas/store'
import { addNode, bootServer, createCanvas, request, until } from '../testing'

vi.mock('../external-canvas/cli', async (original) => ({
  ...(await original<typeof import('../external-canvas/cli')>()),
  runCli: vi.fn(),
}))
const cli = vi.mocked(runCli)
const ref = { provider: 'jimeng-novel' as const, target: '7/1000' }
const context = { projectId: '1000', teamId: '7' }
const success = (data: object) => JSON.stringify({ status: 'success', context, data })
const quote = success({ total: 1, unknownCount: 0 })
const ids = { thread_id: 'thread-1', run_id: 'run-1' }
const running = JSON.stringify({ status: 'running', data: ids })
const arg = (args: string[], key: string) => args[args.indexOf(key) + 1]!
const generated = () => cli.mock.calls.filter(([, a]) => a[0] === 'generate-image')

beforeEach(() => {
  cli.mockReset()
})

async function output(args: string[], data: object) {
  const out = arg(args, '--out')
  await mkdir(out, { recursive: true })
  await sharp({ create: { width: 32, height: 24, channels: 3, background: 'red' } })
    .png()
    .toFile(join(out, 'result.png'))
  return success(data)
}

async function fixture(prompt = '镜头', family: 'canvas' | 'novel' = 'novel', kind = 'image') {
  const app = await bootServer()
  const { server } = app
  const { id, doc } = await createCanvas(server)
  const provider = 'plein/jimeng-' + family
  server.plugins.configs.update(provider, { enabled: true })
  const model = modelRef(provider, family + '-' + kind)
  const target = family === 'novel' ? ref.target : '00000000-0000-4000-8000-000000000001'
  const node = addNode(doc, 'plein/' + kind, {
    name: '本地节点',
    nodeVersion: kind === 'video' ? 2 : 1,
    params: { model, prompt, options: { [model]: { target, creditCeiling: 10 } } },
  })
  const start = async () => {
    const preview = await server.runs.preview(id, node, 'local')
    expect(preview.status, JSON.stringify(preview.blocked)).toBe('ready')
    const job = await server.runs.startChecked(id, node, 'local', preview.inputHash)
    if (!('runId' in job)) throw Error('预览已过期')
    return job.runId
  }
  const post = (op: 'preview' | 'apply', body: object = {}) =>
    request(server, API.externalCanvas(id, op), {
      method: 'POST',
      body: JSON.stringify({ ...ref, ...body }),
    })
  const preview = async () => {
    const response = await post('preview')
    expect(response.status).toBe(200)
    const body = (await response.json()) as ExternalPreview
    return body.rows.find((row) => row.localId === node)!
  }
  const apply = async (
    row: ExternalRow,
    action: 'pull' | 'push' | 'reconcile',
    remoteId?: string,
  ) => {
    const response = await post('apply', {
      rowId: row.rowId,
      revision: row.revision,
      action,
      remoteId,
    })
    expect(response.status, await response.text()).toBe(204)
  }
  return { ...app, id, doc, node, start, preview, apply, target }
}

it('首次查询中断时已持久化可恢复身份，重试仅重新查询', async () => {
  const f = await fixture()
  let queries = 0
  cli.mockImplementation(async (_bin, args) => {
    if (args[0] === 'credit') return quote
    if (args[0] === 'generate-image') return running
    expect(args[0]).toBe('query-result')
    expect(arg(args, '--run-id')).toBe(ids.run_id)
    expect(arg(args, '--thread-id')).toBe(ids.thread_id)
    const row = f.server.db.$client.prepare('SELECT calls FROM jobs').get() as { calls: string }
    expect(Object.values(JSON.parse(row.calls))).toEqual([
      expect.objectContaining({
        state: 'pending',
        remoteId: expect.stringMatching(/^plein-jimeng-novel:/),
      }),
    ])
    if (++queries === 1) throw Error('查询中断')
    return output(args, { nodeId: 'node-done' })
  })
  const run = await f.start()
  expect(await f.server.runs.wait(run)).toBe('succeeded')
  expect(f.server.runs.store.get(run)!.attempts).toBe(2)
  expect(queries).toBe(2)
  expect(generated()).toHaveLength(1)
  expect(linkStore(f.server.db, f.id).list(ref)[0]?.remoteId).toBe('node-done')
}, 12_000)

it('首次查询期间退出，重启后仍只取回同一任务的结果', async () => {
  const f = await fixture()
  let queries = 0
  cli.mockImplementation(async (_bin, args, signal) => {
    if (args[0] === 'credit') return quote
    if (args[0] === 'generate-image') return running
    expect(args[0]).toBe('query-result')
    expect(arg(args, '--run-id')).toBe(ids.run_id)
    if (++queries === 1)
      return new Promise<string>((_, reject) =>
        signal!.addEventListener('abort', () => reject(Error('退出')), { once: true }),
      )
    return output(args, { nodeId: 'node-restarted' })
  })
  const run = await f.start()
  await until(() => queries === 1)
  f.doc.destroy()
  await f.close()
  const restarted = await bootServer({ dataDir: f.dataDir })
  expect(await restarted.server.runs.wait(run)).toBe('succeeded')
  expect(generated()).toHaveLength(1)
  expect(queries).toBe(2)
  expect(linkStore(restarted.server.db, f.id).list(ref)[0]?.remoteId).toBe('node-restarted')
})

it.each([true, false])(
  '短剧同步成功但没有输出目录，可查询身份为 %s 时不重复提交',
  async (identifiable) => {
    const f = await fixture()
    cli.mockImplementation(async (_bin, args) => {
      if (args[0] === 'credit') return quote
      if (args[0] === 'generate-image') return success(identifiable ? ids : {})
      return output(args, { nodeId: 'node-recovered' })
    })
    const run = await f.start()
    expect(await f.server.runs.wait(run)).toBe(identifiable ? 'succeeded' : 'failed')
    expect(generated()).toHaveLength(1)
    if (!identifiable) {
      expect(Object.values(JSON.parse(f.server.runs.store.get(run)!.calls))).toEqual([
        expect.objectContaining({ state: 'unknown' }),
      ])
      expect(cli).toHaveBeenCalledTimes(2)
    } else expect(cli.mock.calls[2]![1][0]).toBe('query-result')
  },
)

it('短剧未返回节点 ID 时保留待核对绑定，明确核对后才关联节点', async () => {
  const f = await fixture()
  cli.mockImplementation(async (_bin, args) => {
    if (args[0] === 'credit') return quote
    if (args[0] === 'generate-image') return running
    if (args[0] === 'query-result') return output(args, {})
    expect(args[1]).toBe('list')
    return success({
      items: [
        {
          nodeId: 'node-real',
          type: 'image',
          config: { name: '镜头', generation: { prompt: '镜头' } },
        },
      ],
    })
  })
  const run = await f.start()
  expect(await f.server.runs.wait(run)).toBe('succeeded')
  for (let i = 0; i < 2; i++)
    expect(await f.preview()).toMatchObject({ state: 'pending', remoteId: null })
  // Older journals used a run ID in place of a node ID. These stay reconcilable.
  const store = linkStore(f.server.db, f.id)
  store.save({ ...store.list(ref)[0]!, remoteId: 'run:12345' })
  expect(await f.preview()).toMatchObject({ state: 'pending', remoteId: null })
  await f.apply(await f.preview(), 'reconcile', 'node-real')
  expect(await f.preview()).toMatchObject({ state: 'synced', remoteId: 'node-real' })
  expect(generated()).toHaveLength(1)
})

it.each(['', '节点原文'])(
  '上游文本生成后首轮同步不写空，后续改名保留原始提示词 %j',
  async (own) => {
    const f = await fixture(own)
    const source = createElement(f.doc, {
      kind: 'markdown',
      x: 0,
      y: 0,
      w: 200,
      h: 100,
      text: '上游桥段',
    })
    connect(f.doc, [source, 'text'], [f.node, 'prompt'])
    const prompt = [own, '上游桥段'].filter(Boolean).join('\n\n')
    const config = { type: 'image', name: prompt.replace(/\s+/g, ' '), generation: { prompt } }
    const card = { nodeId: 'node-linked', type: 'image', config }
    let writes = 0
    cli.mockImplementation(async (_bin, args) => {
      if (args[0] === 'credit') return quote
      if (args[0] === 'generate-image') {
        expect(arg(args, '--prompt')).toBe(prompt)
        return output(args, { nodeId: card.nodeId })
      }
      if (args[1] === 'list') return success({ items: [card] })
      if (args[1] === 'get') return success(card)
      expect(args[1]).toBe('update')
      writes++
      if (args.includes('--input-file'))
        Object.assign(config, JSON.parse(await readFile(arg(args, '--input-file'), 'utf8')))
      if (args.includes('--prompt')) config.generation.prompt = arg(args, '--prompt')
      if (args.includes('--prompt-file'))
        config.generation.prompt = await readFile(arg(args, '--prompt-file'), 'utf8')
      return success(card)
    })
    const run = await f.start()
    expect(await f.server.runs.wait(run)).toBe('succeeded')
    expect((await f.preview()).state).toBe('synced')
    expect(writes).toBe(0)
    updateElement(f.doc, f.node, { name: '第二幕' })
    await f.apply(await f.preview(), 'push')
    expect(config.name).toBe('第二幕')
    expect(config.generation.prompt).toBe(prompt)
    expect((await f.preview()).state).toBe('synced')
    config.name = '远端更名'
    await f.apply(await f.preview(), 'pull')
    expect(f.doc.get(f.node)?.params?.prompt).toBe(own)
    expect((await f.preview()).state).toBe('synced')
    if (!own) {
      deleteElements(f.doc, [f.node])
      const deleted = await f.preview()
      expect(deleted.state).toBe('missing-local')
      await f.apply(deleted, 'pull')
      expect(f.doc.get(f.node)?.params?.prompt).toBe(prompt)
      expect((await f.preview()).state).toBe('synced')
    }
    setParam(f.doc, f.node, 'prompt', '明确修改')
    await f.apply(await f.preview(), 'push')
    expect(config.generation.prompt).toBe('明确修改')
    expect((await f.preview()).state).toBe('synced')
  },
)

it('短剧视频默认开启同步音频，文生视频无需读取参考素材', async () => {
  const f = await fixture('视频镜头', 'novel', 'video')
  cli.mockResolvedValueOnce(quote).mockResolvedValueOnce(JSON.stringify({ status: 'running' }))
  // Stop at the mock submission boundary without returning any query identity.
  const run = await f.start()
  await f.server.runs.wait(run)
  expect(cli.mock.calls.map(([, args]) => args[0])).toEqual(['credit', 'generate-video'])
  const args = cli.mock.calls[1]![1]
  expect(arg(args, '--generate-audio')).toBe('true')
  expect(args).not.toContain('--audio')
  expect(arg(args, '--model')).toBe('Seedance_2.6')
})

it.each(['novel', 'canvas'] as const)(
  '配乐节点可配置 %s 项目，预览与执行均使用目标和上限',
  async (family) => {
    const f = await fixture('素材描述', family, 'music')
    cli.mockImplementation(async (_bin, args) => {
      if (args[0] === 'credit') return quote
      if (args[1] === 'show')
        return JSON.stringify({
          ok: true,
          data: {
            draftVersion: 1,
            nodes: [
              {
                node: { nodeId: arg(args, '--node-id'), type: 'audio', resources: [] },
                result: 'FOUND',
              },
            ],
          },
        })
      // No media is generated. Exercise argument assembly only.
      return family === 'novel' ? success({}) : JSON.stringify({ ok: true, data: {} })
    })
    const run = await f.start()
    await f.server.runs.wait(run)
    const args = cli.mock.calls.find(([, a]) => a[0] === 'generate-audio' || a[1] === 'create')![1]
    expect(arg(args, '--project-id')).toBe(family === 'novel' ? '1000' : f.target)
    expect(arg(args, '--model')).toBe(family === 'novel' ? 'seedaudio_1.5' : 'legacy_tts')
    if (family === 'novel') expect(arg(args, '--team-id')).toBe('7')
    else expect(arg(args, '--credit-ceiling')).toBe('10')
  },
)

it('轮询中途才返回节点身份，重启后沿用该身份，不重发生成', async () => {
  const f = await fixture()
  let queries = 0
  cli.mockImplementation(async (_bin, args) => {
    if (args[0] === 'credit') return quote
    if (args[0] === 'generate-image') return running
    expect(args[0]).toBe('query-result')
    if (++queries === 1)
      return JSON.stringify({ status: 'running', data: { ...ids, nodeId: 'known-midway' } })
    return output(args, {})
  })
  const run = await f.start()
  await until(() => {
    const calls = JSON.parse(f.server.runs.store.get(run)?.calls ?? '{}') as Record<
      string,
      { remoteId?: string }
    >
    const remote = Object.values(calls)[0]?.remoteId
    if (!remote) return false
    const status = JSON.parse(Buffer.from(remote.split(':').at(-1)!, 'base64url').toString())
    return status.nodeId === 'known-midway'
  })
  f.doc.destroy()
  await f.close()
  const restarted = await bootServer({ dataDir: f.dataDir })
  expect(await restarted.server.runs.wait(run)).toBe('succeeded')
  expect(linkStore(restarted.server.db, f.id).list(ref)[0]?.remoteId).toBe('known-midway')
  expect(queries).toBe(2)
  expect(generated()).toHaveLength(1)
})

it('提交与查询返回不同节点时保留待核对绑定，仍可接收本次素材', async () => {
  const f = await fixture()
  cli.mockImplementation(async (_bin, args) => {
    if (args[0] === 'credit') return quote
    if (args[0] === 'generate-image')
      return JSON.stringify({ status: 'running', data: { ...ids, nodeId: 'node-a' } })
    return output(args, { ...ids, nodeId: 'node-b' })
  })
  expect(await f.server.runs.wait(await f.start())).toBe('succeeded')
  expect(linkStore(f.server.db, f.id).list(ref)[0]?.remoteId).toBeNull()
  expect(generated()).toHaveLength(1)
})

it('全能画布回执丢失后，只有同一提交身份的重放可恢复已有素材', async () => {
  const f = await fixture('镜头', 'canvas')
  const submissions: string[] = []
  const downloads: string[] = []
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } })
    .png()
    .toBuffer()
  cli.mockImplementation(async (_bin, args) => {
    const reply = (data: object) => JSON.stringify({ ok: true, data })
    const node = (ids: number[]) => ({
      nodeId: arg(args, '--node-id'),
      type: 'image',
      title: '镜头',
      resources: ids.map((id) => ({
        resourceId: 'resource_' + id,
        type: 'image',
        status: 'success',
      })),
    })
    if (args[1] === 'show')
      return reply({
        draftVersion: 1,
        nodes: [{ result: 'FOUND', node: node(submissions.length ? [1, 2] : [1]) }],
      })
    if (args[1] === 'create') {
      submissions.push(arg(args, '--submit-id'))
      if (submissions.length === 1) throw new Error('第一次 CLI 生成回执丢失')
      return reply({ node: node([2]) })
    }
    expect(args[1]).toBe('download')
    const resourceId = args[2]!
    downloads.push(resourceId)
    const path = arg(args, '--output')
    await writeFile(path, bytes)
    return reply({
      resourceId,
      path,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
  })
  const run = await f.start()
  expect(await f.server.runs.wait(run)).toBe('succeeded')
  expect(submissions).toHaveLength(2)
  expect(submissions[1]).toBe(submissions[0])
  expect(downloads).toEqual(['resource_2'])
})

it('成功查询才补齐的节点身份在首次取件失败后仍可恢复', async () => {
  const f = await fixture()
  let queries = 0
  cli.mockImplementation(async (_bin, args) => {
    if (args[0] === 'credit') return quote
    if (args[0] === 'generate-image') return running
    expect(args[0]).toBe('query-result')
    if (++queries === 1) return success({ ...ids, nodeId: 'node-before-download' })
    return output(args, {})
  })
  const run = await f.start()
  expect(await f.server.runs.wait(run)).toBe('succeeded')
  expect(generated()).toHaveLength(1)
  expect(queries).toBe(2)
  expect(linkStore(f.server.db, f.id).list(ref)[0]?.remoteId).toBe('node-before-download')
})
