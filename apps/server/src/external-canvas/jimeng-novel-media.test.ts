import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { readFile } from 'node:fs/promises'
import { runCli } from './cli'
import { jimengNovelMedia } from './jimeng-novel-media'

vi.mock('./cli', () => ({ runCli: vi.fn() }))
const cli = vi.mocked(runCli)
const target = '10001'
const media = { nodeId: '201', assetId: '301', title: '镜头', kind: 'video' as const }
const reply = (data: unknown, team?: string) =>
  JSON.stringify({ status: 'success', data, context: { projectId: target, teamId: team } })
const selection = (id = media.assetId) => ({
  nodeId: media.nodeId,
  config: { type: media.kind },
  state: { selectedAssetId: id },
})

beforeEach(() => {
  cli.mockReset()
})

describe('短剧素材', () => {
  it('从当前选中项列出可下载的角色设定图；空间未知时关闭写入', async () => {
    cli.mockResolvedValueOnce(
      reply({
        items: [
          { nodeId: '201', type: 'role', selectedAssetId: '301', config: { name: '角色' } },
          { nodeId: '202', type: 'video', config: { name: '未采用' } },
        ],
      }),
    )
    expect(await jimengNovelMedia.listMedia(target)).toEqual([
      { nodeId: '201', assetId: '301', title: '角色', kind: 'image', replaceable: false },
    ])
    expect(cli).toHaveBeenCalledTimes(1)
  })

  it('按节点 ID 复核选中版本，准确继承当前状态与可写空间', async () => {
    cli
      .mockResolvedValueOnce(
        reply({ ...selection(), config: { type: 'video', name: '镜头' } }, '0'),
      )
      .mockResolvedValueOnce(reply({ items: [{ projectId: target, name: '验收' }] }, '0'))
    expect(await jimengNovelMedia.readMedia!(target, media.nodeId)).toEqual([
      { ...media, replaceable: true },
    ])
    expect(cli.mock.calls[0]?.[1]?.slice(0, 4)).toEqual(['node', 'get', '--node-id', media.nodeId])
    expect(cli.mock.calls.some(([, args]) => args[0] === 'node' && args[1] === 'list')).toBe(false)
  })

  it('素材在下载期间被切换时丢弃下载回执', async () => {
    cli.mockResolvedValueOnce(
      reply({ nodeId: media.nodeId, assetId: '其他素材', localPath: '/tmp/selected.mp4' }),
    )
    await expect(jimengNovelMedia.download(target, media, '/tmp/selected.mp4')).rejects.toThrow()
  })

  it('没有能够定位目标空间的凭据时，在上传前结束', async () => {
    cli.mockResolvedValueOnce(reply(selection()))
    await expect(jimengNovelMedia.replace!(target, media, '/tmp/selected.mp4')).rejects.toThrow(
      '空间',
    )
    expect(cli).toHaveBeenCalledTimes(1)
  })

  it('准备替换时节点已开始生成，跳过上传', async () => {
    const current = selection()
    cli.mockResolvedValueOnce(
      reply({ ...current, state: { ...current.state, status: 'running' } }, '12'),
    )
    await expect(jimengNovelMedia.replace!(target, media, '/tmp/selected.mp4')).rejects.toThrow(
      '正在生成',
    )
    expect(cli).toHaveBeenCalledTimes(1)
  })

  it('列项目返回的空间与请求不符时阻止上传', async () => {
    cli
      .mockResolvedValueOnce(reply(selection(), '12'))
      .mockResolvedValueOnce(reply({ items: [{ projectId: target, name: '验收' }] }, '13'))
    await expect(jimengNovelMedia.replace!(target, media, '/tmp/selected.mp4')).rejects.toThrow(
      '未确认目标空间',
    )
    expect(cli).toHaveBeenCalledTimes(2)
  })

  it('显式使用同一空间上传，二次核对选中项后回写资产 ID', async () => {
    cli
      .mockResolvedValueOnce(reply(selection(), '0'))
      .mockResolvedValueOnce(reply({ items: [{ projectId: target, name: '验收' }] }, '0'))
      .mockResolvedValueOnce(reply({ assetId: '302', type: 'video', status: 'ready' }, '0'))
      .mockResolvedValueOnce(reply(selection(), '0'))
      .mockImplementationOnce(async (_bin, args) => {
        expect(args).toEqual(expect.arrayContaining(['--team-id', '0', '--node-id', media.nodeId]))
        expect(JSON.parse(await readFile(args[args.indexOf('--input-file') + 1]!, 'utf8'))).toEqual(
          { assetId: '302' },
        )
        return reply(selection('302'), '0')
      })
    expect(await jimengNovelMedia.replace!(target, media, '/tmp/selected.mp4')).toBe('302')
    expect(cli.mock.calls[2]?.[1]).toEqual(
      expect.arrayContaining([
        'resource',
        'upload',
        '--file',
        '/tmp/selected.mp4',
        '--team-id',
        '0',
      ]),
    )
  })

  it('在限定短剧项目下载与替换，上传只传已确认的空间，节点命令另带项目', async () => {
    const scope = '987/' + target
    cli
      .mockResolvedValueOnce(
        reply(
          { nodeId: media.nodeId, assetId: media.assetId, localPath: '/tmp/selected.mp4' },
          '987',
        ),
      )
      .mockResolvedValueOnce(reply(selection(), '987'))
      .mockResolvedValueOnce(reply({ items: [{ projectId: target, name: '项目' }] }, '987'))
      .mockResolvedValueOnce(reply({ assetId: '302', type: 'video', status: 'ready' }, '987'))
      .mockResolvedValueOnce(reply(selection(), '987'))
      .mockResolvedValueOnce(reply(selection('302'), '987'))
    await jimengNovelMedia.download(scope, media, '/tmp/selected.mp4')
    expect(await jimengNovelMedia.replace!(scope, media, '/tmp/selected.mp4')).toBe('302')
    for (const [, args] of cli.mock.calls) {
      expect(args.filter((a) => a === '--team-id')).toHaveLength(1)
      expect(args[args.indexOf('--team-id') + 1]).toBe('987')
      if (args[0] === 'node') expect(args[args.indexOf('--project-id') + 1]).toBe(target)
      else expect(args).not.toContain('--project-id')
      expect(['download', 'get', 'list', 'upload', 'update']).toContain(args[1])
    }
  })

  it('上传期间选中项变化时保留原有绑定', async () => {
    cli
      .mockResolvedValueOnce(reply(selection(), '12'))
      .mockResolvedValueOnce(reply({ items: [{ projectId: target, name: '验收' }] }, '12'))
      .mockResolvedValueOnce(reply({ assetId: '302', type: 'video', status: 'ready' }, '12'))
      .mockResolvedValueOnce(reply(selection('310'), '12'))
    await expect(jimengNovelMedia.replace!(target, media, '/tmp/selected.mp4')).rejects.toThrow(
      '已变化',
    )
    expect(cli).toHaveBeenCalledTimes(4)
  })
})

it('短剧只传到项目所在的明确空间，不更新节点', async () => {
  const source = { kind: 'image' as const, title: '剧照', path: '/tmp/frame.png' }
  const upload = (id: string) => jimengNovelMedia.upload!(id, source, 'op')
  await expect(upload(target)).rejects.toThrow('空间')
  cli.mockResolvedValueOnce(reply({ items: [] }, '0'))
  await expect(upload('0/' + target)).rejects.toThrow('不在')
  cli
    .mockResolvedValueOnce(reply({ items: [{ projectId: target, name: '验收' }] }, '0'))
    .mockResolvedValueOnce(reply({ assetId: '300', type: 'image', status: 'ready' }, '0'))
  expect(await upload('0/' + target)).toBe('300')
  expect(cli.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([
    ['canvas', 'list'],
    ['canvas', 'list'],
    ['resource', 'upload'],
  ])
  expect(cli.mock.calls[2]![1]).toContain('0')
})

it('短剧项目核实后取消时不再发起空间上传', async () => {
  const cancel = new AbortController()
  cli.mockImplementationOnce(async () => {
    cancel.abort()
    return reply({ items: [{ projectId: target, name: '短剧' }] }, '0')
  })
  await expect(
    jimengNovelMedia.upload!(
      '0/' + target,
      { kind: 'video', title: '镜头', path: '/tmp/clip.mp4' },
      'op',
      cancel.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(cli).toHaveBeenCalledTimes(1)
  expect(cli.mock.calls[0]![2]).toBe(cancel.signal)
})

it('千节点短剧分批核对前后版本，定向读取所选节点且限制并发', async () => {
  const ids = Array.from({ length: 1000 }, (_, i) => String(1000 + i))
  let active = 0,
    peak = 0
  cli.mockImplementation(async (_binary, args) => {
    if (args[0] !== 'node' || args[1] !== 'get') throw new Error('不应重复扫描整个项目')
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    const id = args[args.indexOf('--node-id') + 1]!
    return reply(
      {
        nodeId: id,
        config: { type: 'image', name: id },
        state: { selectedAssetId: 'asset_' + id },
      },
      '0',
    )
  })
  const selected = jimengNovelMedia.readImportMedia!
  for (let offset = 0; offset < ids.length; offset += 16) {
    const group = ids.slice(offset, offset + 16)
    const before = await selected('0/' + target, [...group, group[0]!])
    expect(before.map((m) => m.nodeId)).toEqual(group)
    expect(await selected('0/' + target, group)).toEqual(before)
  }
  expect(peak).toBe(4)
  expect(cli).toHaveBeenCalledTimes(ids.length * 2)
})

it('短剧定向读取拒绝串节点和跨空间混合回执', async () => {
  const selected = jimengNovelMedia.readImportMedia!
  cli.mockResolvedValueOnce(reply(selection(), '0'))
  await expect(selected('0/' + target, ['202'])).rejects.toThrow('节点 ID')
  cli
    .mockResolvedValueOnce(reply(selection(), '0'))
    .mockResolvedValueOnce(reply({ ...selection(), nodeId: '202' }, '7'))
  await expect(selected(target, ['201', '202'])).rejects.toThrow('空间发生变化')
})

it('单页短剧核对一批只需两次实时列表，换版和移到下一页的素材仍逐一核实', async () => {
  const scope = '8/' + target
  const ids = Array.from({ length: 16 }, (_, i) => String(200 + i))
  const cards = ids.map((id) => ({
    nodeId: id,
    type: 'role',
    config: { name: id },
    selectedAssetId: 'asset_' + id,
  }))
  const first = reply({ items: cards }, '8')
  cli.mockResolvedValueOnce(first)
  await jimengNovelMedia.listMedia(scope)
  cli.mockClear()
  const selected = jimengNovelMedia.readImportMedia!
  cli.mockResolvedValueOnce(first)
  expect((await selected(scope, ids)).map((m) => m.nodeId)).toEqual(ids)
  cli.mockResolvedValueOnce(
    reply({ items: cards.map((c, i) => (i ? c : { ...c, selectedAssetId: 'changed' })) }, '8'),
  )
  expect((await selected(scope, ids))[0]?.assetId).toBe('changed')
  expect(cli.mock.calls.map(([, args]) => args[1])).toEqual(['list', 'list'])
  cli
    .mockResolvedValueOnce(reply({ items: cards.slice(1), nextCursor: 'do-not-use' }, '8'))
    .mockResolvedValueOnce(
      reply({ nodeId: ids[0], config: { type: 'role' }, state: { selectedAssetId: 'moved' } }, '8'),
    )
  const moved = await selected(scope, ids)
  expect(moved.map((m) => m.nodeId)).toEqual(ids)
  expect(moved[0]?.assetId).toBe('moved')
  expect(cli.mock.calls.at(-1)?.[1].slice(0, 4)).toEqual(['node', 'get', '--node-id', ids[0]])
  expect(cli.mock.calls.every(([, args]) => !args.includes('--cursor'))).toBe(true)
})

it('大项目列表预览后仅合并首屏请求，不重用旧快照游标或反复遍历项目', async () => {
  const scope = '9/' + target
  const ids = Array.from({ length: 1000 }, (_, i) => String(1000 + i))
  let preview = true
  let pages = 0,
    gets = 0
  cli.mockImplementation(async (_bin, args) => {
    if (args[1] === 'list') {
      const start = args.includes('--cursor') ? Number(argValue(args, '--cursor')) : 0
      if (!preview) {
        expect(start).toBe(0)
        pages++
      }
      const items = ids
        .slice(start, start + 100)
        .map((nodeId) => ({ nodeId, type: 'role', config: {}, selectedAssetId: 'asset_' + nodeId }))
      return reply(
        { items, nextCursor: start + 100 < ids.length ? String(start + 100) : undefined },
        '9',
      )
    }
    expect(args[1]).toBe('get')
    gets++
    const nodeId = argValue(args, '--node-id')
    return reply(
      { nodeId, config: { type: 'role' }, state: { selectedAssetId: 'asset_' + nodeId } },
      '9',
    )
  })
  function argValue(args: string[], key: string) {
    return args[args.indexOf(key) + 1]!
  }
  expect(await jimengNovelMedia.listMedia(scope)).toHaveLength(ids.length)
  preview = false
  for (let start = 0; start < ids.length; start += 16) {
    const group = ids.slice(start, start + 16)
    for (let check = 0; check < 2; check++)
      expect((await jimengNovelMedia.readImportMedia!(scope, group)).map((m) => m.nodeId)).toEqual(
        group,
      )
  }
  expect({ pages, gets }).toEqual({ pages: 14, gets: 1800 })
})
