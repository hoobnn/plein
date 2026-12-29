import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import type { ProviderContext, ProviderRequest } from '@plein/plugin-sdk'
import { runCli } from '../external-canvas/cli'
import {
  jimengCanvasCliProvider as canvas,
  jimengNovelCliProvider as novel,
} from './external-canvas-provider'

vi.mock('../external-canvas/cli', () => ({ runCli: vi.fn() }))
const cli = vi.mocked(runCli)
beforeEach(() => {
  cli.mockReset()
})

function context() {
  const read = vi.fn(async () => ({ data: new Uint8Array([1]), mime: 'audio/mpeg' }))
  const ctx = {
    settings: {},
    signal: new AbortController().signal,
    files: { read },
    log: vi.fn(),
  } as unknown as ProviderContext<Record<string, never>>
  return { ctx, read }
}

const canvasTarget = '00000000-0000-4000-8000-000000000001'
const project = { projectId: '1000', teamId: '7' }
const extra = { target: '7/1000', creditCeiling: 10 }
const quote = (total: unknown = 1, unknownCount: unknown = 0, context = project) =>
  JSON.stringify({ status: 'success', data: { total, unknownCount }, context })
const running = JSON.stringify({ status: 'running', data: { thread_id: 'th1', run_id: 'r1' } })
const imageRequest: ProviderRequest<'image.generate'> = {
  capability: 'image.generate',
  model: 'novel-image',
  input: { prompt: '画面', count: 1, extra },
}
const arg = (args: string[], name: string) => args[args.indexOf(name) + 1]!
const command = (name: string) => cli.mock.calls.find(([, args]) => args.includes(name))![1]
const png = () => sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } })

it.each([
  quote(null),
  quote(''),
  quote(' '),
  quote(false),
  quote(-1),
  quote(1, -1),
  quote(1, 'unknown'),
  quote(1, 1),
  quote(1, null),
  quote(11),
  quote(1, 0, { ...project, teamId: '8' }),
  quote(1, 0, { ...project, projectId: '1001' }),
])('短剧拒绝无法确认、超限或目标不符的报价 %s', async (raw) => {
  cli.mockResolvedValueOnce(raw)
  await expect(novel.submit(imageRequest, context().ctx)).rejects.toThrow('报价')
  expect(cli).toHaveBeenCalledTimes(1)
  expect(cli.mock.calls[0]![1].slice(0, 2)).toEqual(['credit', 'estimate'])
})

it.each([0, 10])('报价 %i 未超限，提交绑定到报价确认的空间并完整传递图片参数', async (total) => {
  cli.mockResolvedValueOnce(quote(total)).mockResolvedValueOnce(running)
  const request = {
    ...imageRequest,
    input: {
      prompt: '画面',
      resolution: '4K',
      extra: { ...extra, target: '1000', aspectRatio: '16:9' },
    },
  }
  await expect(novel.submit(request, context().ctx)).resolves.toMatchObject({
    state: 'pending',
    pollAfterMs: 0,
  })
  expect(cli).toHaveBeenCalledTimes(2)
  for (const cmd of ['credit', 'generate-image']) {
    expect(arg(command(cmd), '--resolution')).toBe('4K')
    expect(arg(command(cmd), '--model')).toBe('seedream_5.5')
  }
  expect(arg(command('generate-image'), '--team-id')).toBe('7')
  expect(arg(command('generate-image'), '--ratio')).toBe('16:9')
})

it.each([true, false])('短剧视频的同步音频开关 %s 独立于音频参考', async (audio) => {
  const { ctx, read } = context()
  const ref = { kind: 'audio' as const, assetId: 'sound' }
  cli.mockResolvedValueOnce(quote()).mockResolvedValueOnce(running)
  await novel.submit(
    {
      capability: 'video.generate',
      model: 'novel-video',
      input: {
        prompt: '镜头',
        audio,
        references: [ref],
        duration: 4,
        aspectRatio: '9:16',
        resolution: '1080P',
        extra,
      },
    },
    ctx,
  )
  expect(read).toHaveBeenCalledExactlyOnceWith(ref)
  for (const cmd of ['credit', 'generate-video']) {
    expect(arg(command(cmd), '--model')).toBe('Seedance_2.6')
    expect(arg(command(cmd), '--resolution')).toBe('1080P')
    expect(arg(command(cmd), '--duration')).toBe('4')
  }
  const args = command('generate-video')
  expect(arg(args, '--audio')).toMatch(/\.mp3$/)
  expect(arg(args, '--generate-audio')).toBe(String(audio))
  expect(arg(args, '--ratio')).toBe('9:16')
})

it('短剧模型专属选项覆盖通用参数，报价与提交使用同一组参数', async () => {
  const { ctx, read } = context()
  cli.mockResolvedValueOnce(quote()).mockResolvedValueOnce(running)
  await novel.submit(
    {
      capability: 'video.generate',
      model: 'novel-video',
      input: {
        prompt: '视频',
        audio: true,
        duration: 4,
        resolution: '1080P',
        aspectRatio: '9:16',
        extra: {
          ...extra,
          remoteModel: '专用模型',
          duration: 6,
          resolution: '720P',
          ratio: '1:1',
          generateAudio: false,
        },
      },
    },
    ctx,
  )
  expect(read).not.toHaveBeenCalled()
  for (const name of ['credit', 'generate-video']) {
    expect(arg(command(name), '--model')).toBe('专用模型')
    expect(arg(command(name), '--duration')).toBe('6')
    expect(arg(command(name), '--resolution')).toBe('720P')
  }
  expect(arg(command('generate-video'), '--ratio')).toBe('1:1')
  expect(arg(command('generate-video'), '--generate-audio')).toBe('false')
})

it('短剧配音默认使用音频模型，报价和生成均使用所选音色', async () => {
  cli.mockResolvedValueOnce(quote()).mockResolvedValueOnce(running)
  await novel.submit(
    {
      capability: 'audio.speech',
      model: 'novel-speech',
      input: { text: '台词', voice: 'v1', extra },
    },
    context().ctx,
  )
  expect(arg(command('credit'), '--model')).toBe('seedaudio_1.5')
  expect(arg(command('credit'), '--param')).toBe('voiceId=v1')
  expect(arg(command('generate-audio'), '--model')).toBe('seedaudio_1.5')
  expect(JSON.parse(arg(command('generate-audio'), '--parameters'))).toEqual({ voiceId: 'v1' })
})

it('全能画布缺少积分上限时不读取或上传参考与首尾帧', async () => {
  const { ctx, read } = context()
  const ref = { kind: 'image' as const, assetId: 'frame' }
  const options = { target: canvasTarget }
  expect(
    canvas.models.find((m) => m.id === 'canvas-image')?.options?.safeParse(options).success,
  ).toBe(false)
  for (const request of [
    {
      capability: 'image.generate',
      model: 'canvas-image',
      input: { prompt: '图片', references: [ref], extra: options },
    },
    {
      capability: 'video.generate',
      model: 'canvas-video',
      input: { prompt: '视频', firstFrame: ref, lastFrame: ref, extra: options },
    },
  ] as const) {
    await expect(canvas.submit(request, ctx)).rejects.toMatchObject({ code: 'invalid_input' })
  }
  expect(read).not.toHaveBeenCalled()
  expect(cli).not.toHaveBeenCalled()
})

const canvasOptions = { target: canvasTarget, creditCeiling: 10 }
const canvasReply = (data: unknown) => JSON.stringify({ ok: true, data })

it.each([
  ['canvas-image', 'image.generate', 'high_aes_general_v50_flash'],
  ['canvas-video', 'video.generate', 'dreamina_happywan'],
  ['canvas-speech', 'audio.speech', 'legacy_tts'],
] as const)('全能画布 %s 传递能力对应的模型与通用参数', async (model, capability, expected) => {
  cli.mockImplementation(async (_bin, args) => {
    if (args[1] === 'show')
      return canvasReply({
        draftVersion: 1,
        nodes: [{ nodeId: arg(args, '--node-id'), result: 'NOT_FOUND' }],
      })
    throw Error('停在模拟创建命令')
  })
  const input =
    capability === 'audio.speech'
      ? { text: '台词', voice: 'voice123', extra: canvasOptions }
      : capability === 'video.generate'
        ? { prompt: '视频', aspectRatio: '9:16', resolution: '1080P', extra: canvasOptions }
        : { prompt: '图片', resolution: '4K', extra: { ...canvasOptions, aspectRatio: '16:9' } }
  await expect(canvas.submit({ model, capability, input }, context().ctx)).rejects.toThrow(
    '模拟创建命令',
  )
  const args = command('create')
  expect(arg(args, '--model')).toBe(expected)
  if (capability === 'audio.speech') expect(arg(args, '--voice-id')).toBe('voice123')
  else {
    expect(arg(args, '--resolution')).toBe(input.resolution)
    expect(arg(args, '--ratio')).toBe(capability === 'video.generate' ? '9:16' : '16:9')
  }
})

it.each([
  { count: 1, before: [1], reported: [2], shown: [1, 2], expected: [2] },
  { count: 1, before: [1], reported: [1, 2], shown: [3, 1, 2], expected: [2] },
  { count: 1, before: [1], reported: [1], shown: [1, 2], expected: [] },
  { count: 1, before: [1, 2], reported: [2], shown: [1, 2], expected: [2], replay: true },
  { count: 1, before: [1, 2], reported: [2], shown: [1, 2], expected: [] },
  { count: 1, before: [1], reported: [1, 2], shown: [1, 2], waiting: [2], expected: [] },
  { count: 1, before: [1], reported: [1], shown: [1, 2], waiting: [2], expected: [], replay: true },
  { count: 2, before: [1], reported: [2, 3], shown: [3, 1, 2], expected: [2, 3] },
  { count: 1, before: [1], reported: [], shown: [2, 1], expected: [2] },
  { count: 1, before: [1], reported: [], shown: [1], expected: [] },
  { count: 1, before: null, reported: [], shown: [1], expected: [] },
  { count: 1, before: [1], reported: [], shown: [1, 2, 3], expected: [] },
])(
  '全能画布按回执或新增资源恢复本次图片 $expected',
  async ({ count, before, reported, shown, expected, waiting = [], replay = false }) => {
    const bytes = await png().png().toBuffer()
    const downloads: string[] = []
    let submitted = false
    cli.mockImplementation(async (_bin, args) => {
      const node = (ids: number[] | null) => ({
        nodeId: arg(args, '--node-id'),
        type: 'image',
        resources: ids?.map((id) => ({
          resourceId: 'resource_' + id,
          type: 'image',
          status: waiting.includes(id) ? 'running' : 'success',
        })),
      })
      if (args[1] === 'show')
        return canvasReply({
          draftVersion: submitted ? 2 : 1,
          nodes: [{ result: 'FOUND', node: node(submitted ? shown : before) }],
        })
      if (args[1] === 'create') {
        submitted = true
        return canvasReply(reported.length ? { node: node(reported) } : {})
      }
      const resourceId = args[2]!
      downloads.push(resourceId)
      const path = arg(args, '--output')
      await writeFile(path, bytes)
      return canvasReply({
        resourceId,
        path,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    })
    const result = canvas.submit(
      {
        capability: 'image.generate',
        model: 'canvas-image',
        input: { prompt: '图片', count, extra: canvasOptions },
      },
      Object.assign(context().ctx, { isSubmissionReplay: replay }),
    )
    if (expected.length)
      await expect(result).resolves.toMatchObject({
        state: 'succeeded',
        outputs: expected.map(() => ({ mime: 'image/png' })),
      })
    else await expect(result).rejects.toMatchObject({ retryable: false })
    expect(downloads).toEqual(expected.map((id) => 'resource_' + id))
  },
)

it('短剧嵌套目录只接收有效图片，保留 JPEG、PNG 的真实类型', async () => {
  cli.mockResolvedValueOnce(quote()).mockImplementationOnce(async (_bin, args) => {
    const dir = join(arg(args, '--out'), 'episode')
    await mkdir(dir, { recursive: true })
    await Promise.all([
      png().jpeg().toFile(join(dir, 'a.jpg')),
      png().png().toFile(join(dir, 'b.png')),
      writeFile(join(dir, 'receipt.json'), '{}'),
      writeFile(join(dir, 'invalid.png'), 'not a real image'),
    ])
    return JSON.stringify({ status: 'success', data: { nodeId: 'node-1' } })
  })
  const result = await novel.submit(imageRequest, context().ctx)
  expect(result.state).toBe('succeeded')
  if (result.state === 'succeeded') {
    expect(result.outputs).toHaveLength(2)
    expect(result.outputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mime: 'image/jpeg', kind: 'image', name: 'episode/a.jpg' }),
        expect.objectContaining({ mime: 'image/png', kind: 'image', name: 'episode/b.png' }),
      ]),
    )
  }
})

it.each([
  { context: { ...project, teamId: '8' }, data: {} },
  { context: project, data: { run_id: 'another-run' } },
  { context: project, data: { thread_id: 'another-thread' } },
])('短剧拒绝串项目或串任务的查询身份 %s', async (receipt) => {
  const { ctx } = context()
  cli
    .mockResolvedValueOnce(quote())
    .mockResolvedValueOnce(running)
    .mockResolvedValueOnce(JSON.stringify({ status: 'running', ...receipt }))
  const submitted = await novel.submit(imageRequest, ctx)
  if (submitted.state !== 'pending') throw Error('缺少轮询身份')
  await expect(novel.poll!(submitted.remoteId, ctx)).rejects.toMatchObject({
    retryable: true,
    message: expect.stringContaining('原任务不符'),
  })
})

it('生成回执与已确认空间不符时，不接受其查询身份', async () => {
  cli.mockResolvedValueOnce(quote()).mockResolvedValueOnce(
    JSON.stringify({
      status: 'running',
      context: { ...project, teamId: '9' },
      data: { thread_id: 'th1', run_id: 'r1' },
    }),
  )
  await expect(novel.submit(imageRequest, context().ctx)).rejects.toMatchObject({
    outcome: 'unknown',
    retryable: false,
  })
  expect(cli).toHaveBeenCalledTimes(2)
})
