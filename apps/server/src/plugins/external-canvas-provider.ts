import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { z } from 'zod'
import {
  definePlugin,
  defineProvider,
  defineServerPlugin,
  PLUGIN_API_VERSION,
  ProviderError,
  type AssetRef,
  type ProviderContext,
  type ProviderOutput,
  type ProviderRequest,
  type RemoteModel,
} from '@plein/plugin-sdk'
import {
  call,
  checkTarget,
  jimengCreateNodeId,
  readNodes,
} from '../external-canvas/jimeng-canvas-client'
import { jimengCanvasMedia } from '../external-canvas/jimeng-canvas-media'
import { parseNovelTarget } from '../external-canvas/targets'
import { runCli } from '../external-canvas/cli'
import { operationUuid } from '../external-canvas/jimeng-canvas-media'
import {
  SHUTDOWN,
  unknownSubmit,
  type ExternalExecutionContext,
  type ExternalSyncBinding,
} from './provider-protocol'

/**
 * Official canvas CLIs are deliberately exposed as ordinary Plein providers.
 * The CLI remains the source of truth for authentication, pricing and remote
 * node persistence. Plein only stages references, waits for completion and
 * ingests the resulting bytes into its own asset store.
 */

const targetField = z.string().trim().min(1).meta({
  title: '外部画布项目',
  description: '即梦全能画布填 UUID，短剧画布填项目 ID 或 空间 ID/项目 ID',
})
const creditCeilingField = z.number().int().positive().optional().meta({
  title: '积分上限',
  description: '必填。只允许 CLI 报价不超过这个值时自动运行，避免误扣费。',
})

const canvasOptions = z
  .object({
    target: targetField,
    remoteModel: z.string().trim().min(1).default('high_aes_general_v50_flash').meta({
      title: '外部模型 ID',
      description: '可用 dreamina-canvas model ls 查询',
    }),
    ratio: z.string().trim().min(1).optional().meta({ title: '比例' }),
    resolution: z.string().trim().min(1).optional().meta({ title: '分辨率' }),
    quality: z.string().trim().min(1).optional().meta({ title: '画质' }),
    background: z.string().trim().min(1).optional().meta({ title: '背景' }),
    duration: z.number().positive().optional().meta({ title: '时长（秒）' }),
    scenario: z.enum(['text-reading', 'omni-dubbing']).optional().meta({ title: '配音场景' }),
    voiceId: z.string().trim().min(1).optional().meta({ title: '音色 ID' }),
    creditCeiling: creditCeilingField,
  })
  .passthrough()

const novelOptions = z
  .object({
    target: targetField,
    remoteModel: z.string().trim().min(1).default('seedream_5.5').meta({
      title: '外部模型 ID',
      description: '可用 jimeng-novel model list 查询',
    }),
    ratio: z.string().trim().min(1).optional().meta({ title: '比例' }),
    resolution: z.string().trim().min(1).optional().meta({ title: '分辨率' }),
    duration: z.number().positive().optional().meta({ title: '时长（秒）' }),
    generateAudio: z.boolean().optional().meta({ title: '生成同步音频' }),
    taskType: z.string().trim().min(1).optional().meta({ title: '视频任务类型' }),
    parameters: z.record(z.string(), z.unknown()).optional().meta({
      title: '音频参数',
      description: '按 jimeng-novel model describe 返回的参数填写',
    }),
    creditCeiling: creditCeilingField,
  })
  .passthrough()

function optionsOf<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input ?? {})
  if (!parsed.success)
    throw new ProviderError('invalid_input', `外部画布参数无效：${parsed.error.message}`)
  return parsed.data
}

function mime(kind: 'image' | 'video' | 'audio') {
  return kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : 'audio/mpeg'
}

function extension(kind: 'image' | 'video' | 'audio') {
  return kind === 'image' ? '.png' : kind === 'video' ? '.mp4' : '.mp3'
}

function titleFrom(prompt: string, fallback: string) {
  const title = prompt.trim().replace(/\s+/g, ' ').slice(0, 120)
  return title || fallback
}

function promptOf(input: Record<string, unknown>) {
  for (const value of [input.prompt, input.text]) {
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

function operationId(ctx: ProviderContext, purpose: string) {
  return operationUuid(ctx.idempotencyKey ?? randomUUID(), purpose)
}

type RuntimeContext = ProviderContext & {
  execution?: ExternalExecutionContext
  onExternalSync?: (binding: ExternalSyncBinding) => void
}

type NovelEnvelope = {
  status?: unknown
  data?: {
    nodeId?: unknown
    thread_id?: unknown
    run_id?: unknown
  }
  error?: { message?: unknown }
}

type NovelPending = {
  target: string
  teamId?: string
  threadId: string
  runId: string
  nodeId?: string
  title: string
  text: string
  operation: string
}

type NovelWaitResult =
  | ProviderOutput[]
  | { state: 'pending'; remoteId: string; pollAfterMs: number }

const novelPendingPrefix = 'plein-jimeng-novel:v1:'

function encodeNovelPending(value: NovelPending) {
  return novelPendingPrefix + Buffer.from(JSON.stringify(value)).toString('base64url')
}

function decodeNovelPending(value: string): NovelPending | null {
  if (!value.startsWith(novelPendingPrefix)) return null
  try {
    const parsed = JSON.parse(
      Buffer.from(value.slice(novelPendingPrefix.length), 'base64url').toString('utf8'),
    ) as Partial<NovelPending>
    if (
      typeof parsed.target !== 'string' ||
      typeof parsed.threadId !== 'string' ||
      typeof parsed.runId !== 'string' ||
      typeof parsed.title !== 'string' ||
      typeof parsed.text !== 'string' ||
      typeof parsed.operation !== 'string'
    )
      return null
    return {
      target: parsed.target,
      ...(typeof parsed.teamId === 'string' ? { teamId: parsed.teamId } : {}),
      threadId: parsed.threadId,
      runId: parsed.runId,
      ...(typeof parsed.nodeId === 'string' ? { nodeId: parsed.nodeId } : {}),
      title: parsed.title,
      text: parsed.text,
      operation: parsed.operation,
    }
  } catch {
    return null
  }
}

function parseNovelEnvelope(raw: string): NovelEnvelope {
  try {
    const parsed = JSON.parse(raw) as NovelEnvelope
    if (!parsed || typeof parsed !== 'object') throw new Error('响应不是 JSON 对象')
    return parsed
  } catch (error) {
    throw new ProviderError(
      'unavailable',
      `即梦短剧返回了无法解析的结果：${(error as Error).message}`,
      { retryable: true },
    )
  }
}

function runtimeOperationId(ctx: ProviderContext) {
  const runtime = ctx as RuntimeContext
  return operationUuid(
    runtime.execution?.nodeId ?? ctx.idempotencyKey ?? randomUUID(),
    'external-runtime',
  )
}

function notifyExternal(
  ctx: ProviderContext,
  binding: Omit<ExternalSyncBinding, 'operationId'>,
  operation: string,
) {
  ;(ctx as RuntimeContext).onExternalSync?.({ ...binding, operationId: operation })
}

function requireCeiling(options: { creditCeiling?: number }) {
  if (!options.creditCeiling)
    throw new ProviderError('invalid_input', '外部画布生成需要填写「积分上限」，用于确认本次报价。')
  return String(options.creditCeiling)
}

function mediaKind(value: string | undefined): 'image' | 'video' | 'audio' | undefined {
  const kind = value?.toLowerCase()
  return kind === 'image' || kind === 'video' || kind === 'audio' ? kind : undefined
}

async function writeInput(dir: string, index: number, ref: { data: Uint8Array; mime: string }) {
  const suffix = ref.mime.includes('video') ? '.mp4' : ref.mime.includes('audio') ? '.mp3' : '.png'
  const path = join(dir, `reference-${index}${suffix}`)
  await writeFile(path, ref.data)
  return path
}

async function uploadCanvasReferences(
  target: string,
  refs: Array<{ data: Uint8Array; mime: string }>,
  dir: string,
  ctx: ProviderContext,
) {
  const resources: string[] = []
  for (const [index, ref] of refs.entries()) {
    const path = await writeInput(dir, index, ref)
    const id = operationId(ctx, `reference-${index}`)
    const result = z
      .object({
        resourceId: z.string().min(1),
        mediaType: z.string().min(1),
        sourceProjectId: z.string().optional(),
      })
      .parse(
        await call(
          [
            'resource',
            'upload',
            '--project-id',
            target,
            '--resource-id',
            id,
            '--file',
            path,
            '--type',
            ref.mime.includes('video') ? 'video' : ref.mime.includes('audio') ? 'audio' : 'image',
            '--import-kind',
            'local_upload',
          ],
          ctx.signal,
        ),
      )
    if (result.sourceProjectId && result.sourceProjectId.toLowerCase() !== target.toLowerCase())
      throw new ProviderError('unavailable', '外部画布上传素材时返回了其他项目。')
    resources.push(result.resourceId)
  }
  return resources
}

async function downloadCanvasOutputs(
  target: string,
  nodeId: string,
  dir: string,
  signal?: AbortSignal,
): Promise<ProviderOutput[]> {
  const [node] = await readNodes(target, [nodeId], undefined, false, signal)
  if (!node) throw new ProviderError('unavailable', '外部画布节点已消失，无法读取结果。')
  const outputs: ProviderOutput[] = []
  for (const resource of node.resources ?? []) {
    if (resource.status.toLowerCase() !== 'success') continue
    const kind = mediaKind(resource.type)
    if (!kind) continue
    const destination = join(dir, `${outputs.length}${extension(kind)}`)
    await jimengCanvasMedia.download!(
      target,
      {
        nodeId,
        assetId: resource.resourceId,
        kind,
        title: resource.name ?? node.title ?? '',
      },
      destination,
      signal,
    )
    outputs.push({
      type: 'file',
      kind,
      mime: mime(kind),
      data: await readFile(destination),
      name: `${node.title ?? kind}-${outputs.length + 1}${extension(kind)}`,
    })
  }
  if (!outputs.length)
    throw new ProviderError('unavailable', '外部画布已完成，但没有返回可下载的素材。')
  return outputs
}

async function runCanvas(req: ProviderRequest, ctx: ProviderContext): Promise<ProviderOutput[]> {
  const input = req.input as unknown as Record<string, unknown>
  const extra = (input.extra ?? {}) as Record<string, unknown>
  const options = optionsOf(canvasOptions, extra)
  checkTarget(options.target)
  const dir = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'plein-jimeng-runtime-'))
  let generationStarted = false
  try {
    const refs = [
      ...(Array.isArray(input.references) ? (input.references as AssetRef[]) : []),
      ...(input.firstFrame ? [input.firstFrame as AssetRef] : []),
      ...(input.lastFrame ? [input.lastFrame as AssetRef] : []),
    ]
    const files = []
    for (const ref of refs) files.push(await ctx.files.read(ref))
    const resourceIds = files.length
      ? await uploadCanvasReferences(options.target, files, dir, ctx)
      : []
    const node = runtimeOperationId(ctx)
    const nodeId = jimengCreateNodeId(node)
    const common = [
      '--project-id',
      options.target,
      '--node-id',
      nodeId,
      '--update-id',
      operationId(ctx, 'runtime-save'),
      '--submit-id',
      operationId(ctx, 'runtime-submit'),
      '--model',
      options.remoteModel,
      '--prompt',
      promptOf(input),
      '--title',
      titleFrom(
        promptOf(input),
        req.capability === 'image.generate' ? 'Plein 外部图片' : 'Plein 外部生成',
      ),
      '--credit-ceiling',
      requireCeiling(options),
      '--run',
      '--wait',
      '--yes',
    ]
    const args = [
      'node',
      'create',
      req.capability === 'image.generate'
        ? 'image'
        : req.capability === 'video.generate'
          ? 'video'
          : 'audio',
      ...common,
    ]
    if (req.capability === 'image.generate') {
      args.push(
        '--mode',
        resourceIds.length ? 'i2i' : 't2i',
        '--count',
        String(typeof input.count === 'number' ? input.count : 1),
      )
      if (options.ratio ?? extra.aspectRatio)
        args.push('--ratio', String(options.ratio ?? extra.aspectRatio))
      if (options.resolution) args.push('--resolution', options.resolution)
      if (options.quality) args.push('--quality', options.quality)
      if (options.background) args.push('--background', options.background)
    } else if (req.capability === 'video.generate') {
      const mode = resourceIds.length ? (input.firstFrame ? 'first_last_frame' : 'm2v') : 't2v'
      args.push(
        '--mode',
        mode,
        '--duration',
        String(options.duration ?? (typeof input.duration === 'number' ? input.duration : 5)),
      )
      if (options.ratio ?? input.aspectRatio)
        args.push('--ratio', String(options.ratio ?? input.aspectRatio))
      if (options.resolution) args.push('--resolution', options.resolution)
    } else {
      args.push('--mode', req.capability === 'audio.music' ? 'music' : 'tts')
      if (options.duration ?? input.duration)
        args.push('--duration', String(options.duration ?? input.duration))
      if (options.scenario) args.push('--scenario', options.scenario)
      if (options.voiceId) args.push('--voice-id', options.voiceId)
    }
    for (const resource of resourceIds) args.push('--ref', `res:${resource}`)
    generationStarted = true
    await call(args, ctx.signal)
    const outputs = await downloadCanvasOutputs(options.target, nodeId, dir, ctx.signal)
    notifyExternal(
      ctx,
      {
        provider: 'jimeng-canvas',
        target: options.target,
        remoteId: nodeId,
        title: titleFrom(
          promptOf(input),
          req.capability === 'image.generate' ? 'Plein 外部图片' : 'Plein 外部生成',
        ),
        text: promptOf(input),
      },
      node,
    )
    return outputs
  } catch (error) {
    if (ctx.signal.aborted && ctx.signal.reason !== SHUTDOWN) {
      if (generationStarted)
        throw unknownSubmit('即梦全能画布', '任务取消时无法确认远端是否已受理', error)
      throw new ProviderError('cancelled', '已取消', { cause: error })
    }
    if (error instanceof ProviderError) throw error
    throw new ProviderError('unavailable', `即梦全能画布生成失败：${(error as Error).message}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function novelTarget(target: string) {
  const parsed = parseNovelTarget(target)
  return [
    '--project-id',
    parsed.projectId,
    ...(parsed.teamId !== undefined ? ['--team-id', parsed.teamId] : []),
  ]
}

async function novelEstimate(
  req: ProviderRequest,
  input: Record<string, unknown>,
  options: z.infer<typeof novelOptions>,
  signal?: AbortSignal,
) {
  const ceiling = options.creditCeiling
  if (!ceiling)
    throw new ProviderError('invalid_input', '外部画布生成需要填写「积分上限」，用于确认本次报价。')
  const args = [
    'credit',
    'estimate',
    ...novelTarget(options.target),
    '--model',
    options.remoteModel,
    '-j',
    '--full',
  ]
  if (req.capability === 'image.generate') {
    args.push('--type', 'image')
    if (typeof input.count === 'number') args.push('--count', String(input.count))
  } else if (req.capability === 'video.generate') {
    args.push('--type', 'video')
    if (options.duration ?? input.duration)
      args.push('--duration', String(options.duration ?? input.duration))
  } else {
    args.push('--type', 'audio')
    if (options.duration && !Object.hasOwn(options.parameters ?? {}, 'duration'))
      args.push('--param', `duration=${options.duration}`)
  }
  if (options.resolution) args.push('--resolution', options.resolution)
  for (const [key, value] of Object.entries(options.parameters ?? {})) {
    const encoded = typeof value === 'string' ? value : JSON.stringify(value)
    if (encoded !== undefined) args.push('--param', `${key}=${encoded}`)
  }
  const raw = JSON.parse(await runCli('jimeng-novel', args, signal)) as {
    status?: string
    data?: { total?: unknown; unknownCount?: unknown }
    error?: { message?: string }
  }
  if (raw.status !== 'success' && raw.status !== 'ok')
    throw new ProviderError('unavailable', raw.error?.message ?? '即梦短剧报价失败，未启动生成。')
  const total = Number(raw.data?.total)
  if (!Number.isFinite(total) || Number(raw.data?.unknownCount ?? 0) > 0)
    throw new ProviderError('unavailable', '即梦短剧无法确认本次报价，未启动生成。')
  if (total > ceiling)
    throw new ProviderError(
      'quota',
      `即梦短剧报价为 ${total} 积分，超过你设置的上限 ${ceiling}，未启动生成。`,
    )
}

function novelOutputKind(path: string): 'image' | 'video' | 'audio' {
  const suffix = extname(path).toLowerCase()
  return suffix === '.mp4' || suffix === '.mov'
    ? 'video'
    : suffix === '.mp3' || suffix === '.wav'
      ? 'audio'
      : 'image'
}

async function collectNovelOutputs(out: string): Promise<ProviderOutput[]> {
  const files: Array<{ path: string; name: string }> = []
  const visit = async (directory: string, prefix = '') => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const name = join(prefix, entry.name)
      if (entry.isDirectory()) await visit(path, name)
      else if (entry.isFile()) files.push({ path, name })
    }
  }
  await visit(out)
  const outputs: ProviderOutput[] = []
  for (const file of files) {
    const kind = novelOutputKind(file.path)
    outputs.push({
      type: 'file',
      kind,
      mime: mime(kind),
      data: await readFile(file.path),
      name: file.name,
    })
  }
  return outputs
}

function novelPendingFromEnvelope(
  envelope: NovelEnvelope,
  target: string,
  title: string,
  text: string,
  operation: string,
): NovelPending | null {
  const threadId = envelope.data?.thread_id
  const runId = envelope.data?.run_id
  if (typeof threadId !== 'string' || typeof runId !== 'string') return null
  const { teamId } = parseNovelTarget(target)
  return {
    target,
    ...(teamId !== undefined ? { teamId } : {}),
    threadId,
    runId,
    ...(typeof envelope.data?.nodeId === 'string' ? { nodeId: envelope.data.nodeId } : {}),
    title,
    text,
    operation,
  }
}

async function waitNovelResult(
  pending: NovelPending,
  dir: string,
  signal: AbortSignal,
  waitSeconds: number,
): Promise<NovelWaitResult> {
  const out = join(dir, 'out')
  await mkdir(out, { recursive: true })
  const args = [
    'query-result',
    '--thread-id',
    pending.threadId,
    '--run-id',
    pending.runId,
    '--wait',
    String(waitSeconds),
    '--out',
    out + '/',
    '-j',
    '--full',
  ]
  if (pending.teamId !== undefined) args.push('--team-id', pending.teamId)
  const envelope = parseNovelEnvelope(await runCli('jimeng-novel', args, signal))
  if (envelope.status === 'running')
    return {
      state: 'pending',
      remoteId: encodeNovelPending(pending),
      pollAfterMs: 15_000,
    }
  if (envelope.status !== 'success' && envelope.status !== 'ok')
    throw new ProviderError(
      'unavailable',
      typeof envelope.error?.message === 'string'
        ? envelope.error.message
        : '即梦短剧查询结果失败。',
    )
  if (typeof envelope.data?.nodeId === 'string') pending.nodeId = envelope.data.nodeId
  const outputs = await collectNovelOutputs(out)
  if (!outputs.length)
    throw new ProviderError('unavailable', '即梦短剧已完成，但没有返回可下载的素材。')
  return outputs
}

function notifyNovelResult(ctx: ProviderContext, pending: NovelPending) {
  notifyExternal(
    ctx,
    {
      provider: 'jimeng-novel',
      target: pending.target,
      remoteId: pending.nodeId ?? `run:${pending.runId}`,
      title: pending.title,
      text: pending.text,
    },
    pending.operation,
  )
}

async function pollNovel(remoteId: string, ctx: ProviderContext) {
  const pending = decodeNovelPending(remoteId)
  if (!pending)
    return {
      state: 'failed' as const,
      error: { code: 'unknown' as const, message: '即梦短剧恢复信息无效，请重新核对远端任务。' },
    }
  const dir = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'plein-jimeng-novel-poll-'))
  try {
    const result = await waitNovelResult(pending, dir, ctx.signal, 60)
    if (!Array.isArray(result)) return result
    notifyNovelResult(ctx, pending)
    return { state: 'succeeded' as const, outputs: result }
  } catch (error) {
    if (ctx.signal.aborted) throw error
    // CLI/network failures do not prove that the remote task failed. Let the
    // host keep the pending journal so a later retry queries the same run.
    if (!(error instanceof ProviderError) || error.retryable) throw error
    const normalized =
      error instanceof ProviderError
        ? error
        : new ProviderError('unavailable', `即梦短剧查询结果失败：${(error as Error).message}`)
    return {
      state: 'failed' as const,
      error: {
        code: normalized.code,
        message: normalized.message,
        retryable: normalized.retryable,
      },
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function runNovel(
  req: ProviderRequest,
  ctx: ProviderContext,
): Promise<ProviderOutput[] | { state: 'pending'; remoteId: string; pollAfterMs: number }> {
  const input = req.input as unknown as Record<string, unknown>
  const options = optionsOf(novelOptions, input.extra)
  const dir = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'plein-jimeng-novel-runtime-'))
  let generationStarted = false
  try {
    await novelEstimate(req, input, options, ctx.signal)
    const refs = [
      ...(Array.isArray(input.references) ? (input.references as AssetRef[]) : []),
      ...(input.firstFrame ? [input.firstFrame as AssetRef] : []),
      ...(input.lastFrame ? [input.lastFrame as AssetRef] : []),
      ...(input.audio ? [input.audio as AssetRef] : []),
    ]
    const files = []
    for (const ref of refs) files.push(await ctx.files.read(ref))
    const paths = []
    for (const [index, file] of files.entries()) paths.push(await writeInput(dir, index, file))
    const out = join(dir, 'out')
    const title = titleFrom(
      promptOf(input),
      req.capability === 'image.generate' ? 'Plein 外部图片' : 'Plein 外部生成',
    )
    const text = promptOf(input)
    const operation = runtimeOperationId(ctx)
    const command =
      req.capability === 'image.generate'
        ? 'generate-image'
        : req.capability === 'video.generate'
          ? 'generate-video'
          : 'generate-audio'
    const args = [
      command,
      ...novelTarget(options.target),
      '--model',
      options.remoteModel,
      '--wait',
      '900',
      '--out',
      out + '/',
      '-j',
      '--full',
    ]
    args.push('--prompt', promptOf(input))
    if (options.ratio ?? input.aspectRatio)
      args.push('--ratio', String(options.ratio ?? input.aspectRatio))
    if (options.resolution) args.push('--resolution', options.resolution)
    if (req.capability === 'image.generate') {
      if (typeof input.count === 'number') args.push('--generate-image-count', String(input.count))
    } else if (req.capability === 'video.generate') {
      if (options.duration ?? input.duration)
        args.push('--duration', String(options.duration ?? input.duration))
      if (options.generateAudio !== undefined)
        args.push('--generate-audio', String(options.generateAudio))
      if (options.taskType) args.push('--task-type', options.taskType)
    }
    if (req.capability === 'audio.speech' || req.capability === 'audio.music') {
      const parameters = options.parameters
        ? { ...options.parameters }
        : typeof options.duration === 'number'
          ? { duration: String(options.duration) }
          : undefined
      if (parameters && Object.keys(parameters).length)
        args.push('--parameters', JSON.stringify(parameters))
    }
    for (const path of paths) {
      const suffix = extname(path)
      args.push(suffix === '.mp4' ? '--video' : suffix === '.mp3' ? '--audio' : '--image', path)
    }
    generationStarted = true
    let raw: string
    try {
      raw = await runCli('jimeng-novel', args, ctx.signal)
    } catch (error) {
      if (ctx.signal.aborted) throw error
      throw unknownSubmit('即梦短剧画布', 'CLI 未返回生成结果', error)
    }
    let envelope: NovelEnvelope
    try {
      envelope = parseNovelEnvelope(raw)
    } catch (error) {
      throw unknownSubmit('即梦短剧画布', 'CLI 返回了无法核对的生成结果', error)
    }
    if (envelope.status === 'running') {
      const pending = novelPendingFromEnvelope(envelope, options.target, title, text, operation)
      if (!pending)
        throw unknownSubmit(
          '即梦短剧画布',
          '任务仍在运行，但 CLI 没有返回可查询的 thread_id/run_id',
        )
      const result = await waitNovelResult(pending, dir, ctx.signal, 60)
      if (Array.isArray(result)) notifyNovelResult(ctx, pending)
      return result
    }
    const outputs = await collectNovelOutputs(out)
    if (!outputs.length)
      throw new ProviderError(
        'unavailable',
        typeof envelope.error?.message === 'string'
          ? envelope.error.message
          : '即梦短剧已完成，但没有返回可下载的素材。',
      )
    if (typeof envelope.data?.nodeId === 'string') {
      notifyExternal(
        ctx,
        {
          provider: 'jimeng-novel',
          target: options.target,
          remoteId: envelope.data.nodeId,
          title,
          text,
        },
        operation,
      )
    }
    return outputs
  } catch (error) {
    if (ctx.signal.aborted && ctx.signal.reason !== SHUTDOWN) {
      if (generationStarted)
        throw unknownSubmit('即梦短剧画布', '任务取消时无法确认远端是否已受理', error)
      throw new ProviderError('cancelled', '已取消', { cause: error })
    }
    if (error instanceof ProviderError) throw error
    throw new ProviderError('unavailable', `即梦短剧生成失败：${(error as Error).message}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function models(
  prefix: string,
  title: string,
  baseOptions: typeof canvasOptions | typeof novelOptions,
) {
  const defaults =
    prefix === 'novel'
      ? { image: 'seedream_5.5', video: 'Seedance_2.6', audio: 'seedaudio_1.5' }
      : { image: 'high_aes_general_v50_flash', video: 'dreamina_happywan', audio: 'legacy_tts' }
  const withRemoteModel = (model: string) =>
    baseOptions.extend({
      remoteModel: z
        .string()
        .trim()
        .min(1)
        .default(model)
        .meta({
          title: '外部模型 ID',
          description:
            prefix === 'novel'
              ? '可用 jimeng-novel model list 查询'
              : '可用 dreamina-canvas model ls 查询',
          list: `${prefix}-external-model-ids`,
        }),
    })
  return [
    {
      id: `${prefix}-image`,
      title: `${title} · 图片`,
      capabilities: ['image.generate'] as ['image.generate'],
      options: withRemoteModel(defaults.image),
      limits: { count: { max: 4 }, resolutions: ['1K', '2K', '4K'] },
    },
    {
      id: `${prefix}-video`,
      title: `${title} · 视频`,
      capabilities: ['video.generate'] as ['video.generate'],
      options: withRemoteModel(defaults.video),
      limits: {
        count: { max: 1 },
        duration: { min: 1, max: 60 },
        resolutions: ['480P', '720P', '1080P'],
      },
    },
    {
      id: `${prefix}-speech`,
      title: `${title} · 配音`,
      capabilities: ['audio.speech'] as ['audio.speech'],
      options: withRemoteModel(defaults.audio),
    },
    {
      id: `${prefix}-music`,
      title: `${title} · 音乐`,
      capabilities: ['audio.music'] as ['audio.music'],
      options: withRemoteModel(defaults.audio),
    },
  ]
}

function modelKind(value: unknown): RemoteModel['kind'] | undefined {
  if (value === 'image' || value === 'video') return value
  if (value === 'audio') return 'speech'
  if (value === 'music') return 'music'
  return undefined
}

async function listNovelModels(ctx: ProviderContext): Promise<RemoteModel[]> {
  const raw = parseNovelEnvelope(
    await runCli('jimeng-novel', ['model', 'list', '-j', '--full'], ctx.signal),
  )
  if (raw.status !== 'success' && raw.status !== 'ok')
    throw new ProviderError(
      'unavailable',
      typeof raw.error?.message === 'string' ? raw.error.message : '即梦短剧模型列表读取失败。',
    )
  const models = (raw.data as { models?: unknown } | undefined)?.models
  if (!Array.isArray(models)) throw new ProviderError('unavailable', '即梦短剧模型列表格式不兼容。')
  return models.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const entry = item as { key?: unknown; modelId?: unknown; name?: unknown; kind?: unknown }
    const id = typeof entry.key === 'string' ? entry.key : entry.modelId
    if (typeof id !== 'string' || !id.trim()) return []
    const kind = modelKind(entry.kind)
    if (!kind) return []
    return [
      {
        id,
        ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
        ...(kind ? { kind } : {}),
      },
    ]
  })
}

async function listCanvasModels(ctx: ProviderContext): Promise<RemoteModel[]> {
  const result: RemoteModel[] = []
  for (const type of ['image', 'video', 'audio'] as const) {
    const raw = JSON.parse(
      await runCli(
        'dreamina-canvas',
        ['model', 'ls', '--type', type, '--non-interactive', '--format', 'json'],
        ctx.signal,
      ),
    ) as { ok?: unknown; data?: { items?: unknown }; error?: { message?: unknown } }
    if (raw.ok !== true)
      throw new ProviderError(
        'unavailable',
        typeof raw.error?.message === 'string'
          ? raw.error.message
          : '即梦全能画布模型列表读取失败。',
      )
    if (!Array.isArray(raw.data?.items))
      throw new ProviderError('unavailable', '即梦全能画布模型列表格式不兼容。')
    for (const item of raw.data.items) {
      if (!item || typeof item !== 'object') continue
      const entry = item as { model?: unknown; displayName?: unknown }
      if (typeof entry.model !== 'string' || !entry.model.trim()) continue
      result.push({
        id: entry.model,
        ...(typeof entry.displayName === 'string' ? { name: entry.displayName } : {}),
        kind: type === 'audio' ? 'speech' : type,
      })
    }
  }
  const unique = new Map<string, RemoteModel>()
  for (const model of result) if (!unique.has(model.id)) unique.set(model.id, model)
  return [...unique.values()]
}

export const jimengCanvasCliProvider = defineProvider({
  id: 'plein/jimeng-canvas',
  title: '即梦全能画布（CLI）',
  description: '通过官方 dreamina-canvas CLI 生成，并把结果和参考素材同步到同一外部项目。',
  settings: z.object({}),
  secrets: [],
  limits: { concurrency: 1 },
  // node/update/submit IDs are derived from Plein's stable journal key.
  // A retry after an ambiguous CLI exit therefore updates the same remote node.
  idempotent: true,
  models: models('canvas', '即梦全能画布', canvasOptions),
  listRemoteModels: listCanvasModels,
  async test() {
    await runCli('dreamina-canvas', ['auth', 'status', '--non-interactive', '--format', 'json'])
  },
  async submit(req, ctx) {
    return { state: 'succeeded', outputs: await runCanvas(req, ctx) }
  },
})

export const jimengNovelCliProvider = defineProvider({
  id: 'plein/jimeng-novel',
  title: '即梦短剧画布（CLI）',
  description: '通过官方 jimeng-novel CLI 生成，并把结果写入短剧项目后回传 Plein。',
  settings: z.object({}),
  secrets: [],
  // The one-shot generate-* commands create a fresh node on every invocation.
  // Keep concurrency bounded, but leave ambiguous submissions for manual recovery
  // instead of claiming that a retry is safe.
  limits: { concurrency: 1 },
  models: models('novel', '即梦短剧画布', novelOptions),
  listRemoteModels: listNovelModels,
  poll: pollNovel,
  async test() {
    await runCli('jimeng-novel', ['status', '--full', '-j'])
  },
  async submit(req, ctx) {
    const result = await runNovel(req, ctx)
    return Array.isArray(result) ? { state: 'succeeded', outputs: result } : result
  },
})

export const externalCanvasPlugin = defineServerPlugin(
  definePlugin({
    manifest: {
      id: 'plein/external-canvas',
      version: PLUGIN_API_VERSION,
      name: 'External Canvas Runtime',
      engines: { plein: `^${PLUGIN_API_VERSION}` },
      contributes: { providers: ['plein/jimeng-canvas', 'plein/jimeng-novel'] },
      permissions: { assets: 'read', network: [], secrets: [] },
    },
  }),
  { providers: [jimengCanvasCliProvider, jimengNovelCliProvider] },
)
