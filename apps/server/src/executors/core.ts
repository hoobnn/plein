import { imageProcess } from './image-process'
import {
  aiSceneNode,
  aiSummaryNode,
  characterNode,
  effectNode,
  corePlugin,
  imageEditNode,
  imageNode,
  llmNode,
  musicNode,
  propNode,
  sceneNode,
  arrangeSequence,
  sequenceNode,
  sequenceSpec,
  sequenceSourceMap,
  subtitleExportProblem,
  sequenceOverlayProblem,
  speechNode,
  StoryboardDraft,
  stageNode,
  subjectNode,
  motionNode,
  storyboardNode,
  styleNode,
  textNode,
  videoModeProblem,
  videoNode,
  visualText,
  voiceOf,
} from '@plein/nodes'
import {
  type ChatMessage,
  defineExecutor,
  defineServerPlugin,
  type ExecutorContext,
  type ModelSpec,
  imageModelProblem,
  inputAssets,
  inputText,
  modelParamsProblem,
  ProviderError,
  videoTaskOverrides,
} from '@plein/plugin-sdk'
import { z } from 'zod'
import { probeAssets } from '../assets/media-probes'
import { DIRECTION_RULES } from '../prompt/direction'
import { SkippedVideoCall } from '../plugins/provider-protocol'
import { animaticExecutor } from './animatic'
import { shotAnalysisExecutor } from './shot-analysis'
import { aiSceneExecutor, aiSummaryExecutor } from './ai-shot-analysis'
import { deliveryCheckExecutor } from './delivery-check'
import { ensureSubtitleSupport, freezeSubtitleEvidence } from './subtitle-evidence'
import { sfx, transcription, speechDirection, speechVoice } from './audio'

const STRUCTURED_OUTPUT_NODES = new Map(
  [storyboardNode, aiSceneNode, aiSummaryNode].map((node) => [node.type, node.title]),
)

/** 必须在运行前确认模型支持结构化输出的节点。 */
export function structuredOutputProblem(
  spec: Pick<ModelSpec, 'title' | 'features'> | undefined,
  nodeType: string | undefined,
) {
  const node = nodeType ? STRUCTURED_OUTPUT_NODES.get(nodeType) : undefined
  if (!spec || !node || spec.features?.includes('structured')) return null
  return `${spec.title} 不支持结构化输出，${node} 需要它，请选择支持结构化输出的模型`
}

/** 节点选的模型：不替用户挑，没选就报错 */
function pickModel(ctx: ExecutorContext<{ model: string }>, label: string) {
  if (ctx.params.model) return ctx.params.model
  throw new ProviderError('invalid_input', `还没选「${label}」用的模型，请在节点上选择`)
}

/** 所选模型的专属参数 */
function modelOptions(params: { model: string; options: Record<string, unknown> }) {
  const value = params.model ? params.options[params.model] : undefined
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('invalid_input', '当前模型的专属参数格式无效，请修正或恢复默认')
  return value as Record<string, unknown>
}

/** 参数里的文本与上游文本合并：两者都有时参数在前 */
function joinText(own: string, upstream: string | undefined) {
  return [own.trim(), upstream?.trim()].filter(Boolean).join('\n\n')
}

function requireText(text: string, label: string) {
  if (!text) throw new ProviderError('invalid_input', `${label}为空`)
  return text
}

/**
 * 把「本次真正送进模型的 @ 引用」写进节点运行状态。
 * 运行前的解析结果通过隐藏参数带过来（见 node 定义的 `usedRefs`），
 * 用户在节点上能直接看到这次送的是谁、几张参考图；extra 用来补一句提示。
 */
function sayProgress(ctx: ExecutorContext<{ usedRefs?: unknown }>, extra = '') {
  const refs = (ctx.params.usedRefs ?? []) as Array<{ name: string; assetIds: string[] }>
  const shown = refs.length
    ? `本次引用：${refs
        .map((r) => (r.assetIds.length ? `${r.name}（${r.assetIds.length} 张参考图）` : r.name))
        .join('、')}`
    : ''
  const text = [shown, extra].filter(Boolean).join('；')
  if (text) ctx.progress(0, text)
}

const text = defineExecutor(textNode, async ({ params }) => ({
  text: [{ type: 'text', text: params.text }],
}))

const llm = defineExecutor(llmNode, async (ctx) => {
  const { params, inputs } = ctx
  const prompt = requireText(joinText(params.prompt, inputText(inputs, 'prompt')), '提示词')
  const images = inputAssets(inputs, 'images')
  // 模型不支持看图：图送进去读不出来，不如直接说清楚
  const spec = ctx.providers.models('text.chat').find((m) => m.ref === params.model)
  if (images.length && spec && !spec.features?.includes('vision'))
    throw new ProviderError(
      'invalid_input',
      '当前对话模型不支持看图，请换支持图片的模型或断开图片输入',
    )
  sayProgress(ctx)
  const messages: ChatMessage[] = []
  if (params.system.trim()) messages.push({ role: 'system', content: params.system })
  messages.push({
    role: 'user',
    content: images.length
      ? [
          { type: 'text', text: prompt },
          ...images.map((image) => ({ type: 'image' as const, image })),
        ]
      : prompt,
  })
  const res = await ctx.providers.call('text.chat', pickModel(ctx, '对话'), {
    messages,
    temperature: params.temperature,
    // 模型声明的专属参数（推理强度、回答详略、联网搜索等）
    extra: modelOptions(params),
  })
  const out = res.outputs.flatMap((o) =>
    o.type === 'text' ? [o.text] : o.type === 'json' ? [JSON.stringify(o.value)] : [],
  )
  return { text: [{ type: 'text', text: out.join('\n') }] }
})

const image = defineExecutor(imageNode, async (ctx) => {
  const { params, inputs } = ctx
  sayProgress(ctx)
  const model = pickModel(ctx, '生成图片')
  const references = inputAssets(inputs, 'references')
  const options = modelOptions(params)
  const spec = ctx.providers.models('image.generate').find((m) => m.ref === model)
  const issue = spec && imageModelProblem(spec, { ...params, options }, references.length)
  if (issue) throw new ProviderError('invalid_input', issue)
  const res = await ctx.providers.call('image.generate', model, {
    prompt: requireText(joinText(params.prompt, inputText(inputs, 'prompt')), '提示词'),
    references,
    count: params.count,
    // 模型没声明种子时，节点里残留的种子不送给平台
    ...(spec?.limits?.seed && params.seed !== undefined ? { seed: params.seed } : {}),
    resolution: params.resolution || undefined,
    extra: { ...options, aspectRatio: params.aspectRatio },
  })
  return { images: res.assets.map((a) => ({ type: 'image' as const, ...a })) }
})

const imageEdit = defineExecutor(imageEditNode, async (ctx) => {
  const { params, inputs } = ctx
  const [source] = inputAssets(inputs, 'image')
  if (!source) throw new ProviderError('invalid_input', '局部重绘需要连入一张原图')
  const mask = params.mask
  if (!mask)
    throw new ProviderError('invalid_input', '还没画重绘区域：点「画区域」框选或涂抹要改的地方')
  if (mask.sourceAssetId && mask.sourceAssetId !== source.assetId)
    throw new ProviderError('invalid_input', '原图换过了，重绘区域对不上：点「画区域」重新画')
  sayProgress(ctx)
  const model = pickModel(ctx, '局部重绘')
  const spec = ctx.providers.models('image.edit').find((m) => m.ref === model)
  const issue = spec && modelParamsProblem(spec, 'image.edit', params)
  if (issue) throw new ProviderError('invalid_input', issue)
  const res = await ctx.providers.call('image.edit', model, {
    image: source,
    mask: { assetId: mask.assetId, kind: 'image', mime: 'image/png' },
    prompt: requireText(joinText(params.prompt, inputText(inputs, 'prompt')), '提示词'),
    count: params.count,
    extra: modelOptions(params),
  })
  return { images: res.assets.map((a) => ({ type: 'image' as const, ...a })) }
})

const video = defineExecutor(videoNode, async (ctx) => {
  const { params, inputs } = ctx
  const images = inputAssets(inputs, 'images')
  const references = [...images, ...inputAssets(inputs, 'videos'), ...inputAssets(inputs, 'audios')]
  if (params.mode !== 'reference' && references.length > images.length)
    throw new ProviderError('invalid_input', '视频或音频参考需要选择多模态参考模式')
  const problem = videoModeProblem(
    params.mode,
    params.mode === 'reference' ? references.length : images.length,
  )
  if (problem) throw new ProviderError('invalid_input', problem)
  // 文生视频不送图；其余按模式取用连入的图片
  const media =
    params.mode === 'image'
      ? { firstFrame: images[0] }
      : params.mode === 'lastFrame'
        ? { lastFrame: images[0] }
        : params.mode === 'frames'
          ? { firstFrame: images[0], lastFrame: images[1] }
          : params.mode === 'reference'
            ? { references }
            : {}
  sayProgress(ctx)
  const model = pickModel(ctx, '生成视频')
  const spec = ctx.providers.models('video.generate').find((m) => m.ref === model)
  const prompt = joinText(params.prompt, inputText(inputs, 'prompt'))
  const input = {
    prompt:
      spec?.limits?.optionalVideoPrompt && params.mode !== 'text' && references.length
        ? prompt
        : requireText(prompt, '提示词'),
    ...media,
    duration: params.duration,
    aspectRatio: params.aspectRatio,
    resolution: params.resolution || undefined,
    audio: params.audio,
    extra: modelOptions(params),
    ...videoTaskOverrides(params),
  }
  // 平台一次只出一条视频：要几条就并行提交几次
  // 一条失败不影响已经出片（已经计费）的其他条：只把失败的条丢掉
  const settled = await Promise.allSettled(
    Array.from({ length: params.count }, () => ctx.providers.call('video.generate', model, input)),
  )
  // 人工恢复时只有被选中的那一条需要执行，其他槽位保留原编号但不重复入库。
  const attempted = settled.filter(
    (r) => r.status !== 'rejected' || !(r.reason instanceof SkippedVideoCall),
  )
  if (!attempted.length)
    throw new ProviderError('invalid_input', '找不到原视频调用，请核对平台任务；没有重新提交')
  const failures = attempted.filter((r) => r.status === 'rejected')
  if (failures.length === attempted.length) throw failures[0]!.reason
  const assets = settled.flatMap((r, index) =>
    r.status === 'fulfilled'
      ? r.value.assets.map((asset) => ({ ...asset, outputGroup: String(index) }))
      : [],
  )
  if (failures.length) {
    const first = failures[0]!.reason
    const message = first instanceof Error ? first.message : String(first)
    ctx.progress(0, `共 ${attempted.length} 条，${failures.length} 条失败：${message}`)
  }
  return {
    video: assets.filter((a) => a.kind === 'video').map((a) => ({ type: 'video' as const, ...a })),
    // 开了「返回尾帧」的模型多给一张图
    lastFrame: assets
      .filter((a) => a.kind === 'image')
      .map((a) => ({ type: 'image' as const, ...a })),
  }
})

const speech = defineExecutor(speechNode, async (ctx) => {
  const { params, inputs } = ctx
  const text = requireText(joinText(params.text, inputText(inputs, 'text')), '台词')
  // 音色存的是 { provider, voiceId }，送进平台前只取音色 ID：
  // 各家的音色 ID 只在本家平台有效，平台的入参契约不变
  const voice = voiceOf(params)
  const model = pickModel(ctx, '配音')
  const check = speechVoice(model, voice)
  if (check.problem) throw new ProviderError('invalid_input', check.problem, { retryable: false })
  sayProgress(ctx, check.notice)
  const direction = speechDirection(
    model,
    params.instruction,
    modelOptions(params),
    ctx.providers.models('audio.speech').find((spec) => spec.ref === model),
  )
  const res = await ctx.providers.call('audio.speech', model, {
    text,
    voice: voice.voiceId || undefined,
    instruction: direction.instruction,
    // 1 倍是平台默认，不传：有的平台（千问）不接受语速参数
    speed: params.speed === 1 ? undefined : params.speed,
    extra: direction.extra,
  })
  // 台词随语音一起往下游传，序列导出时用作字幕
  return { audio: res.assets.map((a) => ({ type: 'audio' as const, ...a, caption: text })) }
})

const music = defineExecutor(musicNode, async (ctx) => {
  const { params, inputs } = ctx
  const options = modelOptions(params)
  const res = await ctx.providers.call('audio.music', pickModel(ctx, '配乐'), {
    prompt: requireText(joinText(params.prompt, inputText(inputs, 'prompt')), '描述'),
    duration: params.duration,
    ...(Object.keys(options).length ? { extra: options } : {}),
  })
  return {
    audio: res.assets
      .filter((a) => a.kind === 'audio')
      .map((a) => ({ type: 'audio' as const, ...a })),
  }
})

/** 基础节点插件的服务端部分：声明来自 @plein/nodes，执行器在这里 */
const STORYBOARD_SYSTEM = `你是短剧导演兼分镜师。把剧本拆成镜头，按 JSON Schema 输出。
先列出全片的 subjects：反复出现或推动剧情的人物、场景和关键道具，写明类型和外观。会说话、有名字的动物归人物；路灯、餐具、雨具这类一带而过的环境物件不列。没有名字的地点取一个简短的地名。
每个镜头按分镜表的各列写清：时长（秒，按台词量和动作量估算，控制在 4–12 秒；一镜装不下就拆成相邻的几镜，不把多轮对话塞进一镜）、画面描述（只写看得见的画面，会直接用作生成提示词）、景别、光影氛围（lighting）、对白（说话人与台词）、音效、运镜（cameraMotion，这一镜唯一的主运镜）、机位角度（cameraAngle，如平视、低角度仰拍、高角度俯拍、过肩、主观视角）。
另外写：出场的角色、所在场景和画面里的关键道具（characters 字段，只写 subjects 里的名字；给了角色 / 场景 / 道具设定清单时，清单里的名字原样写）、情绪（也用作配音语气）、
用于生成分镜图的画面提示词（这一镜开始那一刻的画面，具体可画：人物外观动作、构图、环境、光线）、用于图生视频的运动提示词（从首帧接着按时间顺序写人物动作和表演反应；运镜已单列，这里不重复）。
镜号从 1 开始连续编号。

${DIRECTION_RULES}`

const KIND_NAMES = { character: '角色', scene: '场景', prop: '道具' } as const

/** 分镜：剧本 → 结构化分镜表（写回参数由节点声明的 applyOutputs 完成） */
const storyboard = defineExecutor(storyboardNode, async (ctx) => {
  const { params, inputs } = ctx
  const script = requireText(inputText(inputs, 'script') ?? '', '剧本（请连入剧本文本）')
  const style = typeof params.visualStyle === 'string' ? params.visualStyle.trim() : ''
  const known = params.knownSubjects ?? []
  const design = params.creativeDefaults ?? {}
  const mood = visualText(design, true, true)
  const seconds = params.defaultDuration ?? design.pacing?.pacing?.shotSeconds
  const user = [
    `请拆成大约 ${params.shotCount} 个镜头。`,
    seconds && `每镜按 ${seconds} 秒设计动作和对白，长句分到相邻镜头。`,
    design.pacing && `剪辑节奏：${design.pacing.template}`,
    mood && `以下画面设定会按镜头附加，请据此安排场景与动作，避免重复抄写：${mood}`,
    params.prompt.trim() && `补充要求：${params.prompt.trim()}`,
    // 风格由生成时附加；这里告诉模型，免得内容和风格相左
    style &&
      `全局视觉风格：${style}。这段文字会自动附加到每个镜头，画面提示词和运动提示词里不要重复写画风，光影和材质的写法与它一致。`,
    known.length &&
      `角色 / 场景 / 道具设定清单（外观已定，subjects 和提示词照此写，不要改动外观；场景的时间、天气和光线以剧本为准）：\n${known
        .map(
          (item) =>
            `- ${item.name}（${KIND_NAMES[item.kind]}）${item.description && `：${item.description}`}`,
        )
        .join('\n')}\n清单外新出现的人物、场景和关键道具照常列入 subjects。`,
    `<剧本>\n${script}\n</剧本>`,
  ]
    .filter(Boolean)
    .join('\n\n')
  const model = pickModel(ctx, '对话')
  const spec = ctx.providers.models('text.chat').find((m) => m.ref === model)
  const structuredProblem = structuredOutputProblem(spec, storyboardNode.type)
  if (structuredProblem) throw new ProviderError('invalid_input', structuredProblem)
  const res = await ctx.providers.call('text.chat', model, {
    messages: [
      {
        role: 'system',
        content: seconds
          ? STORYBOARD_SYSTEM.replace('4–12 秒', seconds + ' 秒')
          : STORYBOARD_SYSTEM,
      },
      { role: 'user', content: user },
    ],
    jsonSchema: z.toJSONSchema(StoryboardDraft, { io: 'input' }) as Record<string, unknown>,
  })
  const out = res.outputs[0]
  let value: unknown = out?.type === 'json' ? out.value : undefined
  if (out?.type === 'text') {
    try {
      value = JSON.parse(out.text.replace(/^```(?:json)?\s*|\s*```$/g, ''))
    } catch {
      throw new ProviderError('unknown', '模型没有按格式返回分镜，请重试或换一个模型')
    }
  }
  const parsed = StoryboardDraft.safeParse(value)
  if (!parsed.success)
    throw new ProviderError('unknown', '模型返回的分镜格式不对，请重试或换一个模型')
  return { shots: [{ type: 'json', value: parsed.data }] }
})

/** 资产卡：输出连入的参考图，供下游直接连线使用（道具卡、风格卡同理） */
const character = defineExecutor(characterNode, async ({ inputs }) => ({
  images: inputAssets(inputs, 'references').map((a) => ({ type: 'image' as const, ...a })),
}))
const scene = defineExecutor(sceneNode, async ({ inputs }) => ({
  images: inputAssets(inputs, 'references').map((a) => ({ type: 'image' as const, ...a })),
}))
const prop = defineExecutor(propNode, async ({ inputs }) => ({
  images: inputAssets(inputs, 'references').map((a) => ({ type: 'image' as const, ...a })),
}))
const style = defineExecutor(styleNode, async ({ inputs }) => ({
  images: inputAssets(inputs, 'references').map((a) => ({ type: 'image' as const, ...a })),
}))
const effect = defineExecutor(effectNode, async ({ inputs }) => ({
  videos: inputAssets(inputs, 'references').map((a) => ({ type: 'video' as const, ...a })),
}))
const subject = defineExecutor(subjectNode, async ({ inputs }) => ({
  images: inputAssets(inputs, 'references').map((a) => ({ type: 'image' as const, ...a })),
}))

/**
 * 3D 构图：截图由网页渲染后作为节点结果写入，下游直接读结果；
 * 还没截图时没有输出（不报错，实际输入预览里看得到缺这张参考）
 */
const stage = defineExecutor(stageNode, async () => ({ image: [] }))

const motion = defineExecutor(motionNode, async (ctx) => {
  const [image] = inputAssets(ctx.inputs, 'image')
  const [video] = inputAssets(ctx.inputs, 'video')
  ctx.progress(0, '准备动态合成…')
  if (!ctx.media.renderComposition)
    throw new ProviderError('unavailable', '当前宿主不支持动态合成', { retryable: false })
  const out = await ctx.media.renderComposition({ params: ctx.params, image, video })
  return { video: [{ type: 'video', ...out }] }
})

/** 序列：探测各段时长，排好时间线，交给宿主的 ffmpeg 合成 */
const sequence = defineExecutor(sequenceNode, async (ctx) => {
  const { params, inputs } = ctx
  const arranged = arrangeSequence(params, inputs)
  if (arranged.length === 0) throw new ProviderError('invalid_input', '没有连入镜头视频')
  const overlayProblem = sequenceOverlayProblem(params, arranged, inputs.overlays)
  if (overlayProblem) throw new ProviderError('invalid_input', overlayProblem, { retryable: false })
  const subtitleProblem = subtitleExportProblem(params, arranged)
  if (subtitleProblem)
    throw new ProviderError('invalid_input', subtitleProblem, { retryable: false })
  ctx.progress(0, '读取素材…')
  const infos = await probeAssets(
    arranged.flatMap((c) => [c.clip, ...(c.dialogue ? [c.dialogue] : []), ...c.more]),
    (ref) => ctx.media.probe(ref),
    ctx.signal,
  )
  const clips = arranged.map((c) => infos.get(c.clip.assetId)!)
  const dialogue = arranged.map((c) => c.dialogue && infos.get(c.dialogue.assetId))
  const more = arranged.map((c) => c.more.map((m) => infos.get(m.assetId)!))
  if (params.instanceVersion === 2) {
    for (const [index, row] of arranged.entries()) {
      if (row.segment && row.sound === 'legacy')
        throw new ProviderError('invalid_input', '固定段必须明确选择声音路线', { retryable: false })
      if ((row.sound === 'voice' || row.sound === 'mix') && !row.dialogue && !row.more.length)
        throw new ProviderError('invalid_input', '配音或混合实例尚无明确有效的声音素材', {
          retryable: false,
        })
      for (const audio of [dialogue[index], ...more[index]!].filter(Boolean))
        if (!audio!.hasAudio || !audio!.duration || !Number.isFinite(audio!.duration))
          throw new ProviderError('invalid_input', '实例配音文件没有有效音轨', { retryable: false })
      const info = clips[index]!
      // 时间线按画面时长排。自带声音的视频里音轨常比画面长几十毫秒，多出的部分在合成时裁掉
      if (!info.videoDuration || !Number.isFinite(info.videoDuration))
        throw new ProviderError(
          'invalid_input',
          `第 ${index + 1} 段视频读不到画面时长，请重新生成或更换视频`,
          { retryable: false },
        )
      if (
        !row.clip.assetId ||
        !info.hasVideo ||
        !Number.isFinite(info.duration) ||
        !info.duration ||
        row.in >= info.videoDuration ||
        // 固定段的时长是约定好的，出点越过素材结尾说明这段坏了；
        // 跟随来源的实例在素材换成更短的版本时按素材结尾收，和预览一致。
        (row.out !== undefined &&
          (row.out <= row.in ||
            (row.segment !== undefined && row.out > info.videoDuration + 0.001)))
      )
        throw new ProviderError(
          'invalid_input',
          `剪辑实例 ${row.clipInstanceId} 的文件或源区间无效`,
          { retryable: false },
        )
      if (row.segment && Math.abs(row.segment.duration - info.videoDuration) > 1 / 30 + 0.001)
        throw new ProviderError(
          'invalid_input',
          `固定段 ${row.segment.segmentId} 的实际时长与快照不符`,
          { retryable: false },
        )
    }
  }
  const spec = sequenceSpec(
    params,
    arranged,
    {
      clips: clips.map((i) => (params.instanceVersion === 2 ? i.videoDuration : i.duration) ?? 0),
      dialogue: dialogue.map((i) => i?.duration),
      more: more.map((list) => list.map((i) => i.duration)),
    },
    inputs.music,
    undefined,
    undefined,
    inputs.overlays,
  )
  if (spec.clips.length === 0)
    throw new ProviderError('invalid_input', '各段时长都是 0，检查入点和出点')
  await ensureSubtitleSupport(spec)
  ctx.progress(0, '合成中…')
  const subtitleEvidence = freezeSubtitleEvidence(spec)
  const clipEvidence =
    params.instanceVersion === 2
      ? {
          version: 1 as const,
          basis: 'executed-sequence-spec' as const,
          sources: structuredClone(sequenceSourceMap(spec)),
        }
      : undefined
  const out = await ctx.media.compose(spec)
  return {
    video: [
      {
        type: 'video',
        ...out,
        ...(subtitleEvidence ? { subtitleEvidence } : {}),
        ...(clipEvidence ? { clipEvidence } : {}),
      },
    ],
  }
})

export const coreServerPlugin = defineServerPlugin(corePlugin, {
  executors: [
    text,
    llm,
    image,
    imageEdit,
    imageProcess,
    video,
    speech,
    music,
    sfx,
    transcription,
    character,
    scene,
    prop,
    style,
    effect,
    subject,
    storyboard,
    sequence,
    animaticExecutor,
    stage,
    shotAnalysisExecutor,
    aiSceneExecutor,
    aiSummaryExecutor,
    deliveryCheckExecutor,
    motion,
  ],
})
