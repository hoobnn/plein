import { execFileSync } from 'node:child_process'
import { ffmpegBin } from '../assets/media'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { adoptResult, setParam, createElement, setText } from '@plein/doc'
import { API, externalAuthPath, type ExternalMcpScope } from '@plein/protocol'
import sharp from 'sharp'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { runCli } from '../external-canvas/cli'
import { jimengCanvas } from '../external-canvas/jimeng-canvas'
import { jimengCanvasMedia } from '../external-canvas/jimeng-canvas-media'
import { jimengNovel } from '../external-canvas/jimeng-novel'
import { jimengNovelMedia } from '../external-canvas/jimeng-novel-media'
import { linkStore } from '../external-canvas/store'
import { tempDir, bootServer, createCanvas, request } from '../testing'

vi.mock('../external-canvas/cli', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../external-canvas/cli')>()),
  runCli: vi.fn(async () => {
    throw new Error('Unexpected CLI in mock test')
  }),
}))
afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(runCli).mockClear()
})

const novel = { provider: 'jimeng-novel', target: '7/1000' } as const
const canvas = {
  provider: 'jimeng-canvas',
  target: '12451245-abcd-4123-abcd-123456789abc',
} as const
const all: ExternalMcpScope[] = ['read', 'edit', 'destructive']
async function fixture(scopes = all, options?: Parameters<typeof bootServer>[0]) {
  const { server } = await bootServer(options)
  const { id, doc } = await createCanvas(server)
  const token = (
    (await (
      await request(server, '/api/mcp/external', {
        method: 'POST',
        body: JSON.stringify({ name: 'fixture', scopes }),
      })
    ).json()) as { token: string }
  ).token
  // oxlint-disable-next-line typescript/no-explicit-any -- tool responses follow different public contracts
  const rpc = async (method: string, params?: unknown): Promise<Record<string, any>> => {
    const body = (await (
      await server.app.request('/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:8787',
          'content-type': 'application/json',
          authorization: 'Bearer ' + token,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    ).json()) as { result?: object; error?: object }
    return body.result ?? body.error ?? {}
  }
  const call = async (action: string, args: object = {}) => {
    const r = await rpc('tools/call', {
      name: 'external_canvas_' + action,
      arguments: { canvas_id: id, ...args },
    })
    const text = r.content[0].text as string
    return {
      text,
      error: r.structuredContent?.error?.code,
      data: () => JSON.parse(text),
      result: r,
    }
  }
  const internal = (path: string, owner = 'local') =>
    server.canvasApi(
      owner,
      new Request('http://plein.internal' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: novel.provider }),
      }),
    )
  return { server, id, doc, call, rpc, internal }
}

it('只读令牌可从两个 CLI 的可见空间和项目浏览；不发起登录或泄露授权挑战', async () => {
  const f = await fixture(['read'])
  vi.spyOn(jimengCanvas, 'projects').mockResolvedValue([{ id: canvas.target, title: '全能项目' }])
  vi.spyOn(jimengNovel, 'spaces').mockResolvedValue([{ id: '7', title: '团队', current: true }])
  const projects = vi
    .spyOn(jimengNovel, 'projects')
    .mockResolvedValue([{ id: novel.target, title: '短剧项目' }])
  expect((await f.call('projects', { provider: canvas.provider })).data().items[0].id).toBe(
    canvas.target,
  )
  expect((await f.call('spaces', { provider: novel.provider })).data().items[0].id).toBe('7')
  expect(
    (await f.call('projects', { provider: novel.provider, space: '7' })).data().items[0].id,
  ).toBe(novel.target)
  expect(projects).toHaveBeenCalledWith('7')
  vi.mocked(runCli)
    .mockResolvedValueOnce(
      JSON.stringify({
        status: 'success',
        data: {
          status: 'authorization_required',
          challenge: {
            deviceCode: 'fake-device-secret',
            userCode: 'FAKE-USER-CODE',
            verificationUri: 'https://jimeng.jianying.com/auth',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          },
        },
      }),
    )
    .mockResolvedValueOnce(JSON.stringify({ logged_in: false }))
  expect(
    (
      await request(f.server, externalAuthPath(f.id, 'start'), {
        method: 'POST',
        body: JSON.stringify({ provider: novel.provider }),
      })
    ).status,
  ).toBe(200)
  const status = await f.call('status', { provider: novel.provider })
  expect(status.data()).toEqual({ provider: novel.provider, status: 'pending' })
  expect((await f.internal(externalAuthPath(f.id, 'finish'))).status).toBe(404)
  expect((await f.internal(externalAuthPath(f.id, 'start'))).status).toBe(404)
  const tools = (await f.rpc('tools/list')).tools as {
    name: string
    annotations: { openWorldHint: boolean }
  }[]
  expect(
    tools
      .filter((t) => t.name.startsWith('external_canvas_'))
      .map((t) => t.name)
      .sort(),
  ).toEqual(
    [
      'media_list',
      'media_receipts',
      'preview',
      'projects',
      'read_row',
      'spaces',
      'status',
      'targets',
    ].map((n) => 'external_canvas_' + n),
  )
  expect(tools.find((t) => t.name === 'external_canvas_preview')?.annotations.openWorldHint).toBe(
    true,
  )
  expect(
    (
      await f.call('pull_new', {
        ...novel,
        rows: [{ rowId: 'remote/1', revision: '0'.repeat(64) }],
        confirm: true,
      })
    ).error,
  ).toBe('forbidden_scope')
  expect((await f.internal(API.externalCanvas(f.id, 'spaces'), 'other-user')).status).toBe(404)
  expect((await f.call('spaces', { provider: novel.provider, canvas_id: 'missing' })).error).toBe(
    'not_found',
  )
  expect(runCli).toHaveBeenCalledTimes(2)
})

it.each([
  ['全能画布', canvas, jimengCanvas],
  ['短剧', novel, jimengNovel],
] as const)(
  '%s 从逐卡版本确认后拉入、写回；拒绝跨画布、跨项目、陈旧版本和重复覆盖',
  async (_label, target, provider) => {
    const f = await fixture()
    const card = {
      id: '156',
      kind: 'text',
      editable: true,
      fields: { title: '首幕', text: '原稿'.repeat(900) },
    }
    if (provider.canCreateAtPosition)
      vi.spyOn(provider, 'canCreateAtPosition').mockResolvedValue(false)
    if (provider.resolveTarget)
      vi.spyOn(provider, 'resolveTarget').mockImplementation(async (r) => r)
    vi.spyOn(provider, 'list').mockImplementation(async () => [structuredClone(card)])
    vi.spyOn(provider, 'read').mockImplementation(async () => structuredClone(card))
    const update = vi
      .spyOn(provider, 'update')
      .mockImplementation(async (_target, _item, fields) => {
        card.fields = { ...fields }
      })
    const preview = async (args: object = {}) =>
      (await f.call('preview', { ...target, ...args })).data()
    const first = (await preview()).items[0]
    const { rowId, revision } = first
    expect(first).toMatchObject({ state: 'remote-only', actions: ['pull'] })
    const paged = (await f.call('read_row', { ...target, rowId, revision, side: 'remote' })).data()
    const tail = (
      await f.call('read_row', {
        ...target,
        rowId,
        revision,
        side: 'remote',
        offset: paged.next_offset,
      })
    ).data()
    expect(paged.remote.text + tail.remote.text).toBe(card.fields.text)
    const batch = { ...target, rows: [{ rowId, revision }] }
    expect((await f.call('pull_new', batch)).data()).toMatchObject({
      status: 'needs_approval',
      reason: expect.stringContaining(rowId),
    })
    expect(f.doc.size).toBe(0)
    const other = await createCanvas(f.server)
    expect((await f.call('pull_new', { ...batch, canvas_id: other.id, confirm: true })).error).toBe(
      'stale',
    )
    const otherTarget =
      target.provider === 'jimeng-novel' ? '8/1000' : '02451245-abcd-4123-abcd-123456789abc'
    expect((await f.call('pull_new', { ...batch, target: otherTarget, confirm: true })).error).toBe(
      'stale',
    )
    const pulled = (await f.call('pull_new', { ...batch, confirm: true })).data()
    expect((await f.call('targets')).data().items).toEqual([target])
    const bound = (await preview()).items[0]
    const localId = pulled.applied[0].localId
    expect(pulled).toEqual({
      ...target,
      action: 'pull-new',
      imported: 1,
      applied: [{ rowId, localId, remoteId: card.id }],
    })
    expect(bound).toMatchObject({ localId, remoteId: card.id, rowId: 'local/' + localId })
    setText(f.doc, localId, '本机改稿')
    const edited = (await preview()).items[0]
    const push = { ...target, rowId: edited.rowId, revision: edited.revision, action: 'push' }
    expect((await f.call('apply', push)).data().status).toBe('needs_approval')
    expect(update).not.toHaveBeenCalled()
    card.fields.text = '对方也修改'
    expect((await f.call('apply', { ...push, confirm: true })).error).toBe('stale')
    const conflict = (await preview()).items[0]
    expect(conflict.state).toBe('conflict')
    expect(
      (await f.call('apply', { ...push, revision: conflict.revision, confirm: true })).data(),
    ).toEqual({
      ...target,
      success: true,
      action: 'push',
      applied: [{ rowId: push.rowId, localId, remoteId: card.id }],
    })
    expect(card.fields.text).toBe('本机改稿')
    expect(
      (await f.call('apply', { ...push, revision: conflict.revision, confirm: true })).error,
    ).toBe('stale')
    expect(update).toHaveBeenCalledTimes(1)
    const newLocalId = createElement(f.doc, {
      kind: 'markdown',
      name: '同名卡',
      text: '第二稿',
      x: 100,
      y: 200,
      w: 300,
      h: 200,
    })
    const draft = (await preview()).items.find((r: { localId: string }) => r.localId === newLocalId)
    if (provider.validateCreate) vi.spyOn(provider, 'validateCreate').mockResolvedValue()
    const create = vi.spyOn(provider, 'create').mockResolvedValue('fresh-remote-id')
    const createArgs = { ...target, rowId: draft.rowId, revision: draft.revision, action: 'push' }
    expect((await f.call('apply', createArgs)).data().status).toBe('needs_approval')
    expect(create).not.toHaveBeenCalled()
    expect((await f.call('apply', { ...createArgs, confirm: true })).data().applied).toEqual([
      { rowId: draft.rowId, localId: newLocalId, remoteId: 'fresh-remote-id' },
    ])
    expect(create).toHaveBeenCalledTimes(1)
    expect(runCli).not.toHaveBeenCalled()
  },
)

it('只读查看待核对的创建结果保留绑定记录；确认时重新核实旧绑定实际所在的空间', async () => {
  const f = await fixture()
  const legacy = { ...novel, target: '1000' }
  const localId = createElement(f.doc, {
    kind: 'markdown',
    name: '角色',
    text: '新稿',
    x: 0,
    y: 0,
    w: 120,
    h: 60,
  })
  const store = linkStore(f.server.db, f.id)
  store.save({
    ...legacy,
    canvasId: f.id,
    localId,
    operationId: 'candidate',
    baseline: { title: '角色', text: '新稿' },
  })
  let space = '7'
  vi.spyOn(jimengNovel, 'resolveTarget').mockImplementation(async () => space + '/1000')
  vi.spyOn(jimengNovel, 'list').mockResolvedValue([
    {
      id: '987',
      kind: 'text',
      editable: true,
      operationId: 'candidate',
      fields: { title: '角色', text: '新稿' },
    },
  ])
  const preview = (await f.call('preview', legacy)).data()
  expect(preview.resolvedTarget).toBe(novel.target)
  expect(preview.items[0].state).toBe('synced')
  expect(store.list(legacy)[0]?.remoteId).toBeNull()
  const invalid = await f.call('apply', {
    ...legacy,
    resolvedTarget: novel.target,
    rowId: preview.items[0].rowId,
    revision: '0'.repeat(64),
    action: 'unlink',
    confirm: true,
  })
  expect(invalid.error).toBe('stale')
  expect(store.list(legacy)[0]?.remoteId).toBeNull()
  space = '8'
  const { rowId, revision } = preview.items[0]
  const stale = await f.call('apply', {
    ...legacy,
    resolvedTarget: preview.resolvedTarget,
    rowId,
    revision,
    action: 'unlink',
    confirm: true,
  })
  expect(stale.error).toBe('stale')
  expect(store.list(legacy)[0]?.remoteId).toBeNull()
})

it('所选媒体必须保持目标空间和资产版本；导入、替换、发布均先问再执行', async () => {
  const f = await fixture()
  const bytes = await sharp({ create: { width: 3, height: 4, channels: 3, background: 'blue' } })
    .png()
    .toBuffer()
  const row = {
    nodeId: '100',
    assetId: '111',
    kind: 'image',
    title: '样片',
    replaceable: true,
  } as const
  let choices = [row]
  vi.spyOn(jimengNovelMedia, 'resolveTarget').mockResolvedValue(novel.target)
  vi.spyOn(jimengNovelMedia, 'listMedia').mockImplementation(async () => choices)
  vi.spyOn(jimengNovelMedia, 'readMedia').mockImplementation(async () => choices)
  const download = vi
    .spyOn(jimengNovelMedia, 'download')
    .mockImplementation(async (_target, _row, file) => {
      await writeFile(file, bytes)
      return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    })
  const replace = vi.spyOn(jimengNovelMedia, 'replace').mockResolvedValue('222')
  const publish = vi
    .spyOn(jimengCanvasMedia, 'publish')
    .mockResolvedValue({ nodeId: '400', assetId: '500' })
  const listed = (await f.call('media_list', { ...novel, target: '1000' })).data()
  expect(listed).toMatchObject({ target: novel.target, items: [row] })
  const sel = { ...novel, target: listed.target, nodeId: row.nodeId, assetId: row.assetId }
  expect((await f.call('media_import', sel)).data().status).toBe('needs_approval')
  expect(download).not.toHaveBeenCalled()
  expect((await f.call('media_import', { ...sel, target: '1000', confirm: true })).text).toContain(
    '请选择已核实的短剧空间',
  )
  const imported = (await f.call('media_import', { ...sel, confirm: true })).data()
  expect(f.doc.get(imported.elementId)?.assetId).toBe(imported.assetId)
  const replacement = { ...sel, localAssetId: imported.assetId }
  expect((await f.call('media_replace', replacement)).data().status).toBe('needs_approval')
  expect(replace).not.toHaveBeenCalled()
  choices = []
  expect((await f.call('media_replace', { ...replacement, confirm: true })).result.isError).toBe(
    true,
  )
  expect(replace).not.toHaveBeenCalled()
  choices = [row]
  expect((await f.call('media_replace', { ...replacement, confirm: true })).data()).toEqual({
    assetId: '222',
  })
  const exp = { ...canvas, localAssetId: imported.assetId }
  const upload = vi
    .spyOn(jimengCanvasMedia, 'upload')
    .mockImplementation(async (_target, _source, op) => op)
  expect((await f.call('media_upload', exp)).data().status).toBe('needs_approval')
  expect(upload).not.toHaveBeenCalled()
  const first = (await f.call('media_upload', { ...exp, confirm: true })).data()
  expect(first).toEqual({
    ...canvas,
    scope: 'project',
    resourceId: upload.mock.calls[0]![2],
    sourceProjectId: canvas.target,
  })
  expect((await f.call('media_upload', { ...exp, confirm: true })).data()).toEqual(first)
  const spaceUpload = vi.spyOn(jimengNovelMedia, 'upload').mockResolvedValue('1234')
  const short = { ...exp, ...novel, confirm: true }
  expect((await f.call('media_upload', { ...short, target: '1000' })).result.isError).toBe(true)
  expect(spaceUpload).not.toHaveBeenCalled()
  expect((await f.call('media_upload', short)).data()).toEqual({
    ...novel,
    scope: 'space',
    teamId: '7',
    assetId: '1234',
  })
  expect((await f.call('media_receipts', { localAssetId: exp.localAssetId })).data().items).toEqual(
    [first, { ...novel, scope: 'space', teamId: '7', assetId: '1234' }],
  )
  expect(replace).toHaveBeenCalledTimes(1)
  expect((await f.call('media_publish', exp)).data().status).toBe('needs_approval')
  expect(publish).not.toHaveBeenCalled()
  const mismatch = await f.call('media_publish', { ...exp, confirm: true })
  expect(mismatch.result.isError).toBe(true)
  expect(mismatch.text).toContain('已验证的发布身份发生变化')
  publish.mockImplementationOnce(async (_target, _source, op) => ({ nodeId: '400', assetId: op }))
  expect((await f.call('media_publish', { ...exp, confirm: true })).data()).toEqual({
    nodeId: '400',
    assetId: first.resourceId,
  })
  expect(publish.mock.calls.map((args) => args[2])).toEqual([first.resourceId, first.resourceId])
  expect(runCli).not.toHaveBeenCalled()
})

it('非回环服务的界面和内部调用均无即梦业务路由', async () => {
  const f = await fixture(['read'], { env: { PLEIN_HOST: '0.0.0.0', PLEIN_AUTH: 'none' } })
  const path = API.externalCanvas(f.id, 'spaces')
  expect(
    (
      await request(f.server, path, {
        method: 'POST',
        body: JSON.stringify({ provider: novel.provider }),
      })
    ).status,
  ).toBe(404)
  expect((await f.internal(path)).status).toBe(404)
  const tools = (await f.rpc('tools/list')).tools as { name: string }[]
  expect(tools.some((t) => t.name.startsWith('external_canvas_'))).toBe(false)
  expect(
    await f.rpc('tools/call', {
      name: 'external_canvas_spaces',
      arguments: { canvas_id: f.id, provider: novel.provider },
    }),
  ).toMatchObject({ code: -32602, message: expect.stringContaining('Unknown tool') })
  expect(runCli).not.toHaveBeenCalled()
})

it('从官方目录导入、回填候选、按采用图装配双平台草稿，拒绝过期输入', async () => {
  const root = tempDir()
  for (const dir of ['story', 'cast', 'shots']) await mkdir(join(root, dir))
  await writeFile(join(root, 'story/E01.md'), '雨夜')
  await writeFile(join(root, 'cast/林晚.md'), '# 林晚\n## 设定\n主角\n## 默认\n雨衣')
  const md = join(root, 'shots/E01.md')
  const shot =
    '| S01 | 5s |\n<!-- 生成参考（按段填写）\nS01\n林晚=file:cast/林晚.默认.png\n-->\n## S01\n{{林晚}} 转身'
  await writeFile(md, shot)
  const f = await fixture(all, { config: { importRoots: [root] } })
  const tool = async (name: string, args: object = {}) => {
    const r = await f.rpc('tools/call', { name, arguments: { canvas_id: f.id, ...args } })
    expect(r.isError, JSON.stringify(r)).not.toBe(true)
    return JSON.parse(r.content[0].text)
  }
  const sync = () => tool('import_creation_workspace', { path: root })
  expect(await sync()).toMatchObject({ created: 4 })
  const key = 'E01/S01'
  const read = () => tool('get_generation_inputs', { key })
  expect((await read()).issues).toEqual(['缺少采用图 cast/林晚.默认'])
  const paths = [join(root, 'cast/林晚.默认.png'), join(root, 'another.png')]
  for (const [i, path] of paths.entries())
    await sharp({ create: { width: 4, height: 4, channels: 3, background: i ? 'red' : 'blue' } })
      .png()
      .toFile(path)
  expect(await sync()).toMatchObject({ created: 0, attached: 1 })
  const img = 'cast/林晚.默认'
  const original = await read()
  expect(original.issues).toEqual([])
  expect(original.prompt).toBe('{{林晚}} 转身')
  expect([...f.doc.edges()]).toHaveLength(1)
  expect(
    await tool('attach_external_results', { items: paths.map((path) => ({ key: img, path })) }),
  ).toMatchObject([{ added: false }, { added: true }])
  expect((await read()).revision).toBe(original.revision)
  const node = f.doc.get((await tool('get_generation_inputs', { key: img })).element_id)!
  adoptResult(f.doc, node.id, node.results![0]!.id)
  const current = await read()
  expect(current.revision).not.toBe(original.revision)
  const args = {
    ...novel,
    model: 'test',
    ratio: '9:16',
    items: [{ key, revision: current.revision }],
  }
  expect((await f.call('assemble', args)).data().status).toBe('needs_approval')
  const upload = vi.spyOn(jimengNovelMedia, 'upload').mockResolvedValue('a1')
  const run = async (extra: object = {}) =>
    (await f.call('assemble', { ...args, confirm: true, ...extra })).data()
  expect((await run({ items: [{ key, revision: original.revision }] })).items[0].error).toContain(
    '变化',
  )
  expect(upload).not.toHaveBeenCalled()
  const cli = vi.mocked(runCli)
  const card = {
    key,
    nodeId: 'shot1',
    config: {
      type: 'video',
      generation: {
        prompt: current.prompt,
        duration: 5,
        modelId: 'test',
        ratio: '9:16',
        references: [{ name: '林晚', ref: 'resource:a1' }],
      },
    },
  }
  const reply = (data: unknown) =>
    JSON.stringify({ status: 'success', context: { teamId: '7', projectId: '1000' }, data })
  cli
    .mockResolvedValueOnce(reply({ items: [] }))
    .mockResolvedValueOnce(reply(card))
    .mockResolvedValueOnce(reply(card))
  expect((await run()).items).toEqual([{ key, remoteId: 'shot1', reused: false }])
  expect(cli.mock.calls[1]![1]).toContain('林晚=resource:a1')
  cli.mockResolvedValueOnce(reply({ items: [{ ...card, type: 'video' }] }))
  expect((await run()).items[0].reused).toBe(true)
  cli.mockResolvedValueOnce(
    reply({
      items: [
        {
          ...card,
          type: 'video',
          config: { generation: { ...card.config.generation, references: [] } },
        },
      ],
    }),
  )
  expect((await run()).items[0].error).toContain('不一致')
  expect(cli.mock.calls.filter(([, args]) => args[1] === 'create')).toHaveLength(1)
  const clip = { nodeId: 'shot1', assetId: 'clip1', kind: 'video', title: key } as const
  vi.spyOn(jimengNovelMedia, 'readMedia').mockResolvedValue([clip])
  const video = execFileSync(ffmpegBin(), [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=32x32:r=4:d=1',
    '-c:v',
    'h264',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1',
  ])
  vi.spyOn(jimengNovelMedia, 'download').mockImplementation(async (_target, _media, file) =>
    writeFile(file, video),
  )
  const back = await f.call('media_import', {
    ...novel,
    nodeId: clip.nodeId,
    assetId: clip.assetId,
    confirm: true,
  })
  expect(back.data().elementId).toBe(current.element_id)
  expect((await read()).selected).toBe(back.data().assetId)
  const publish = vi
    .spyOn(jimengCanvasMedia, 'publish')
    .mockResolvedValue({ nodeId: 'node_image', assetId: 'a1' })
  const show = (row: object) =>
    JSON.stringify({ ok: true, data: { draftVersion: 1, nodes: [row] } })
  let id = ''
  cli
    .mockImplementationOnce(async (_, argv) => {
      id = argv[argv.indexOf('--node-id') + 1]!
      return show({ nodeId: id, result: 'NOT_FOUND' })
    })
    .mockImplementationOnce(async () =>
      JSON.stringify({ ok: true, data: { node: { nodeId: id, type: 'video' } } }),
    )
    .mockImplementationOnce(async () =>
      show({
        result: 'FOUND',
        node: {
          nodeId: id,
          type: 'video',
          generation: {
            prompt: '{{node:node_image}} 转身',
            mode: 'm2v',
            ratio: '9:16',
            model: 'test',
            durationSeconds: 5,
            references: [{ kind: 'node', id: 'node_image' }],
          },
        },
      }),
    )
  expect((await run(canvas)).items[0]).toMatchObject({ key, reused: false })
  expect(publish.mock.calls[0]![1].importKind).toBe('external_generated')
  expect(cli.mock.calls.some(([, a]) => a.includes('--run') || a.includes('run'))).toBe(false)
  setParam(f.doc, current.element_id, 'prompt', '人工改动')
  await writeFile(md, shot.replace('转身', '挥手'))
  expect((await sync()).conflicts).toEqual([key])
  expect((await read()).prompt).toBe('人工改动')
  expect((await tool('get_production_status')).total).toBe(4)
})
