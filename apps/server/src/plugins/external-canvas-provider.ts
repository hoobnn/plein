import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import { operationUuid } from '../external-canvas/jimeng-canvas-media'
import { nodeId as novelNodeId, verifyNovelReceipt } from '../external-canvas/jimeng-novel'
import { collectNovelOutputs, downloadCanvasOutputs, outputKind } from './external-canvas-results'
import { parseNovelTarget } from '../external-canvas/targets'
import { runCli } from '../external-canvas/cli'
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
const creditCeilingField = z.number().int().positive().meta({
  title: '积分上限',
  description: '必填。只允许 CLI 报价不超过这个值时自动运行，避免误扣费。',
})

const canvasOptions = z
  .object({
    target: targetField,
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

const canvasModels = models('canvas', '即梦全能画布', (remoteModel) =>
  canvasOptions.extend({ remoteModel }),
)
const novelModels = models('novel', '即梦短剧画布', (remoteModel) =>
  novelOptions.extend({ remoteModel }),
)

/** Use the same per-model defaults as the editor. Explicit model options override common controls. */
function optionsOf<T extends z.ZodObject>(
  models: { id: string; options: T }[],
  req: ProviderRequest,
): z.infer<T> {
  const spec = models.find((model) => model.id === req.model)
  if (!spec) throw new ProviderError('invalid_input', '外部画布模型无效，请重新选择。')
  const { input } = req
  const extra = input.extra ?? {}
  const parsed = spec.options.safeParse({
    ...extra,
    ratio: extra.ratio ?? ('aspectRatio' in input ? input.aspectRatio : extra.aspectRatio),
    resolution: extra.resolution ?? ('resolution' in input ? input.resolution : undefined),
    duration: extra.duration ?? ('duration' in input ? input.duration : undefined),
  })
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path[0] === 'creditCeiling'))
      throw new ProviderError('invalid_input', '外部画布生成需要填写正整数的积分上限。')
    throw new ProviderError('invalid_input', `外部画布参数无效：${parsed.error.message}`)
  }
  return parsed.data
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
  isSubmissionReplay?: boolean
  execution?: ExternalExecutionContext
  onExternalSync?: (binding: ExternalSyncBinding) => void
}

type NovelEnvelope = {
  status?: unknown
  context?: { projectId?: unknown; teamId?: unknown }
  data?: {
    nodeId?: unknown
    thread_id?: unknown
    run_id?: unknown
  }
  error?: { message?: unknown }
}

type NovelPending = {
  kind?: ReturnType<typeof outputKind>
  target: string
  teamId?: string
  threadId: string
  runId: string
  nodeId?: string
  conflictingNodeIds?: true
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
      ...(parsed.kind === 'image' || parsed.kind === 'video' || parsed.kind === 'audio'
        ? { kind: parsed.kind }
        : {}),
      target: parsed.target,
      ...(typeof parsed.teamId === 'string' ? { teamId: parsed.teamId } : {}),
      threadId: parsed.threadId,
      runId: parsed.runId,
      ...(parsed.conflictingNodeIds
        ? { conflictingNodeIds: true }
        : { nodeId: novelNodeId.safeParse(parsed.nodeId).data }),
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

function wrongNovelTarget(envelope: NovelEnvelope, target: string) {
  const actual = envelope.context
  if (!actual) return false
  const expected = parseNovelTarget(target)
  return (
    (actual.projectId != null && actual.projectId !== expected.projectId) ||
    (actual.teamId != null &&
      expected.teamId !== undefined &&
      String(actual.teamId) !== expected.teamId)
  )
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

async function writeInput(dir: string, index: number, ref: { data: Uint8Array; mime: string }) {
  const suffix = ref.mime.includes('video') ? '.mp4' : ref.mime.includes('audio') ? '.mp3' : '.png'
  const path = join(dir, `reference-${index}${suffix}`)
  await writeFile(path, ref.data)
  return path
}

function referencesOf(input: ProviderRequest['input']): AssetRef[] {
  return [
    ...('references' in input ? (input.references ?? []) : []),
    ...('firstFrame' in input && input.firstFrame ? [input.firstFrame] : []),
    ...('lastFrame' in input && input.lastFrame ? [input.lastFrame] : []),
  ]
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

async function runCanvas(req: ProviderRequest, ctx: ProviderContext): Promise<ProviderOutput[]> {
  const input = req.input as unknown as Record<string, unknown>
  const options = optionsOf(canvasModels, req)
  checkTarget(options.target)
  const dir = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'plein-jimeng-runtime-'))
  let generationStarted = false
  try {
    const files = []
    for (const ref of referencesOf(req.input)) files.push(await ctx.files.read(ref))
    const resourceIds = files.length
      ? await uploadCanvasReferences(options.target, files, dir, ctx)
      : []
    const node = runtimeOperationId(ctx)
    const nodeId = jimengCreateNodeId(node)
    const kind = outputKind(req.capability)
    const count = kind === 'image' && typeof input.count === 'number' ? input.count : 1
    const text = promptOf(input)
    const title = titleFrom(text, kind === 'image' ? 'Plein 外部图片' : 'Plein 外部生成')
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
      text,
      '--title',
      title,
      '--credit-ceiling',
      String(options.creditCeiling),
      '--run',
      '--wait',
      '--yes',
    ]
    const args = ['node', 'create', kind, ...common]
    if (kind !== 'audio') {
      if (options.ratio) args.push('--ratio', options.ratio)
      if (options.resolution) args.push('--resolution', options.resolution)
    }
    if (req.capability === 'image.generate') {
      args.push('--mode', resourceIds.length ? 'i2i' : 't2i', '--count', String(count))
      if (options.quality) args.push('--quality', options.quality)
      if (options.background) args.push('--background', options.background)
    } else if (req.capability === 'video.generate') {
      const mode = resourceIds.length ? (input.firstFrame ? 'first_last_frame' : 'm2v') : 't2v'
      args.push('--mode', mode, '--duration', String(options.duration ?? 5))
    } else {
      args.push('--mode', req.capability === 'audio.music' ? 'music' : 'tts')
      if (options.duration) args.push('--duration', String(options.duration))
      if (options.scenario) args.push('--scenario', options.scenario)
      const voice = options.voiceId ?? ('voice' in req.input ? req.input.voice : undefined)
      if (voice) args.push('--voice-id', voice)
    }
    for (const resource of resourceIds) args.push('--ref', `res:${resource}`)
    const [before] = await readNodes(options.target, [nodeId], undefined, true, ctx.signal)
    generationStarted = true
    const receipt = await call(args, ctx.signal)
    const result = await downloadCanvasOutputs(
      options.target,
      nodeId,
      dir,
      ctx.signal,
      before,
      receipt,
      kind,
      count,
      !!(ctx as RuntimeContext).isSubmissionReplay,
    )
    notifyExternal(
      ctx,
      {
        provider: 'jimeng-canvas',
        target: options.target,
        remoteId: nodeId,
        title: result.title ?? title,
        text: result.prompt ?? text,
      },
      node,
    )
    return result.outputs
  } catch (error) {
    if (ctx.signal.aborted && ctx.signal.reason !== SHUTDOWN) {
      if (generationStarted)
        throw unknownSubmit('即梦全能画布', '任务取消时无法确认远端是否已受理', error)
      throw new ProviderError('cancelled', '已取消', { cause: error })
    }
    if (error instanceof ProviderError) throw error
    if (generationStarted && ctx.idempotencyKey)
      throw unknownSubmit('即梦全能画布', '生成结果尚未核实', error)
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

const quote = z.object({
  total: z.number().nonnegative(),
  // Older CLIs omit this count when all items are known.
  unknownCount: z.literal(0).optional(),
})

async function novelEstimate(
  req: ProviderRequest,
  input: Record<string, unknown>,
  options: z.infer<(typeof novelModels)[number]['options']>,
  signal?: AbortSignal,
) {
  const ceiling = options.creditCeiling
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
    if (options.duration) args.push('--duration', String(options.duration))
  } else {
    args.push('--type', 'audio')
  }
  if (options.resolution) args.push('--resolution', options.resolution)
  for (const [key, value] of Object.entries(options.parameters ?? {})) {
    const encoded = typeof value === 'string' ? value : JSON.stringify(value)
    if (encoded !== undefined) args.push('--param', `${key}=${encoded}`)
  }
  const raw = await runCli('jimeng-novel', args, signal)
  const location = parseNovelTarget(options.target)
  let receipt
  try {
    receipt = verifyNovelReceipt(raw, location)
  } catch (cause) {
    throw new ProviderError('unavailable', '即梦短剧未确认本次报价或目标项目，未启动生成。', {
      retryable: false,
      cause,
    })
  }
  const parsed = quote.safeParse(receipt.data)
  if (!parsed.success)
    throw new ProviderError('unavailable', '即梦短剧无法确认本次报价，未启动生成。', {
      retryable: false,
    })
  const { total } = parsed.data
  if (total > ceiling)
    throw new ProviderError(
      'quota',
      `即梦短剧报价为 ${total} 积分，超过你设置的上限 ${ceiling}，未启动生成。`,
    )
  return receipt.confirmedTeam === undefined
    ? options.target
    : receipt.confirmedTeam + '/' + location.projectId
}

function novelPendingFromEnvelope(
  envelope: NovelEnvelope,
  target: string,
  title: string,
  text: string,
  operation: string,
  kind: ReturnType<typeof outputKind>,
): NovelPending | null {
  const threadId = envelope.data?.thread_id
  const runId = envelope.data?.run_id
  if (
    typeof threadId !== 'string' ||
    !threadId.trim() ||
    typeof runId !== 'string' ||
    !runId.trim()
  )
    return null
  const { teamId } = parseNovelTarget(target)
  return {
    kind,
    target,
    ...(teamId !== undefined ? { teamId } : {}),
    threadId,
    runId,
    nodeId: novelNodeId.safeParse(envelope.data?.nodeId).data,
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
  const data = envelope.data
  if (
    wrongNovelTarget(envelope, pending.target) ||
    (data?.thread_id != null && data.thread_id !== pending.threadId) ||
    (data?.run_id != null && data.run_id !== pending.runId)
  )
    throw new ProviderError('unavailable', '短剧查询回执与原任务不符，请重新核对。')
  // The node identity may appear only in an intermediate poll. Carry it in
  // the journal through restarts. Conflicting identities require reconciliation.
  const previousNodeId = pending.nodeId
  const reported = novelNodeId.safeParse(data?.nodeId).data
  if (reported && !pending.conflictingNodeIds) {
    if (pending.nodeId && pending.nodeId !== reported) {
      delete pending.nodeId
      pending.conflictingNodeIds = true
    } else pending.nodeId = reported
  }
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
  try {
    return await collectNovelOutputs(out, pending.kind)
  } catch (error) {
    // If the terminal receipt first resolved the node but the local file is
    // unavailable, let the host persist the identity before retrying retrieval.
    if (!signal.aborted && previousNodeId !== pending.nodeId)
      return { state: 'pending', remoteId: encodeNovelPending(pending), pollAfterMs: 0 }
    throw error
  }
}

function notifyNovelResult(
  ctx: ProviderContext,
  pending: Pick<NovelPending, 'target' | 'title' | 'text' | 'operation' | 'nodeId'>,
) {
  notifyExternal(
    ctx,
    {
      provider: 'jimeng-novel',
      target: pending.target,
      remoteId: novelNodeId.safeParse(pending.nodeId).data,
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
    if (!(error instanceof ProviderError))
      throw new ProviderError('unavailable', `即梦短剧查询结果失败：${(error as Error).message}`, {
        retryable: true,
        cause: error,
      })
    if (error.retryable) throw error
    return {
      state: 'failed' as const,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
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
  const options = optionsOf(novelModels, req)
  const kind = outputKind(req.capability)
  if (kind === 'audio') {
    const parameters = { ...options.parameters }
    if (options.duration && parameters.duration === undefined)
      parameters.duration = String(options.duration)
    if (
      typeof input.voice === 'string' &&
      input.voice &&
      !['voiceId', 'voice_id', 'voice'].some((key) => Object.hasOwn(parameters, key))
    )
      parameters.voiceId = input.voice
    options.parameters = parameters
  }
  const dir = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'plein-jimeng-novel-runtime-'))
  let generationStarted = false
  try {
    const target = await novelEstimate(req, input, options, ctx.signal)
    const files = []
    for (const ref of referencesOf(req.input)) files.push(await ctx.files.read(ref))
    const paths = []
    for (const [index, file] of files.entries()) paths.push(await writeInput(dir, index, file))
    const out = join(dir, 'out')
    const title = titleFrom(
      promptOf(input),
      req.capability === 'image.generate' ? 'Plein 外部图片' : 'Plein 外部生成',
    )
    const text = promptOf(input)
    const operation = runtimeOperationId(ctx)
    const args = [
      'generate-' + kind,
      ...novelTarget(target),
      '--model',
      options.remoteModel,
      '--wait',
      '900',
      '--out',
      out + '/',
      '-j',
      '--full',
    ]
    args.push('--prompt', text)
    if (options.ratio) args.push('--ratio', options.ratio)
    if (options.resolution) args.push('--resolution', options.resolution)
    if (req.capability === 'image.generate') {
      if (typeof input.count === 'number') args.push('--generate-image-count', String(input.count))
    } else if (req.capability === 'video.generate') {
      if (options.duration) args.push('--duration', String(options.duration))
      const audio = options.generateAudio ?? input.audio
      if (typeof audio === 'boolean') args.push('--generate-audio', String(audio))
      if (options.taskType) args.push('--task-type', options.taskType)
    }
    if (req.capability === 'audio.speech' || req.capability === 'audio.music') {
      const parameters = options.parameters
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
    if (wrongNovelTarget(envelope, target))
      throw unknownSubmit('即梦短剧画布', '生成回执与报价确认的项目或空间不符')
    const pending = novelPendingFromEnvelope(envelope, target, title, text, operation, kind)
    if (envelope.status === 'running') {
      if (!pending)
        throw unknownSubmit(
          '即梦短剧画布',
          '任务仍在运行，但 CLI 没有返回可查询的 thread_id/run_id',
        )
      // The host journals pending before it calls poll, including the very first query.
      return { state: 'pending', remoteId: encodeNovelPending(pending), pollAfterMs: 0 }
    }
    if (envelope.status !== 'success' && envelope.status !== 'ok')
      throw unknownSubmit('即梦短剧画布', 'CLI 未确认本次生成成功，请核对远端任务')
    try {
      const outputs = await collectNovelOutputs(out, kind)
      notifyNovelResult(ctx, {
        target,
        title,
        text,
        operation,
        nodeId: novelNodeId.safeParse(envelope.data?.nodeId).data,
      })
      return outputs
    } catch (error) {
      // Generation has already completed. Retry retrieval, never generation.
      if (pending)
        return { state: 'pending', remoteId: encodeNovelPending(pending), pollAfterMs: 0 }
      throw unknownSubmit('即梦短剧画布', '已完成但无法取回结果，请到线上画布核对', error)
    }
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

function models<T extends z.ZodObject>(
  prefix: string,
  title: string,
  withOptions: (field: z.ZodDefault<z.ZodString>) => T,
) {
  const defaults =
    prefix === 'novel'
      ? { image: 'seedream_5.5', video: 'Seedance_2.6', audio: 'seedaudio_1.5' }
      : { image: 'high_aes_general_v50_flash', video: 'dreamina_happywan', audio: 'legacy_tts' }
  const withRemoteModel = (model: string) =>
    withOptions(
      z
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
    )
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
      limits: { speed: false as const, instruction: false },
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
  models: canvasModels,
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
  models: novelModels,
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
