import {
  type ModelSpec,
  imageModelProblem,
  imageProcessProblem,
  modelParamsProblem,
  selectedModelOptions,
  videoModelProblem,
  type NodeDefinition,
  type PortValue,
  ProviderError,
} from '@plein/plugin-sdk'
import { videoModeProblem, type VideoMode, voiceOf } from '@plein/nodes'
import { aiAnalysisProblem } from './ai-analysis'
import { speechDirection, speechVoice } from '../executors/audio'
import { modelOptionsProblem } from './model-options'
import { structuredOutputProblem } from '../executors/core'
import { type CanvasElement, type PleinDoc } from '@plein/doc'
import type { InputIssue } from '@plein/protocol'
import { type PluginHost } from '../plugins/host'

const IMAGE_OPERATION_LABELS: Record<string, string> = {
  upscale: 'AI 高清放大',
  outpaint: '扩图',
  cutout: '主体抠图（透明图层）',
}

/** 检查已经解析过的参数和实际送入的素材，预览与执行共用同一组阻断原因。 */
export function checkModelInputs({
  host,
  ownerId,
  el,
  doc,
  canvasId,
  def,
  spec,
  effective,
  inputs,
  notices,
  blocked,
}: {
  host: PluginHost
  ownerId: string
  el: CanvasElement
  doc: PleinDoc
  canvasId?: string
  def: NodeDefinition
  spec?: ModelSpec
  effective: Record<string, unknown>
  inputs: Record<string, PortValue[]>
  notices: InputIssue[]
  blocked: InputIssue[]
}) {
  const limits = spec?.limits
  const report = (message?: string | null) => {
    if (message) blocked.push({ code: 'prepare_failed', message })
  }
  report(aiAnalysisProblem(host, ownerId, el.nodeType!, effective, doc, canvasId))
  const options = effective.options
  const selectedOptions =
    options && typeof options === 'object' && !Array.isArray(options)
      ? (options as Record<string, unknown>)[String(effective.model ?? '')]
      : options
  const optionProblem = modelOptionsProblem(
    spec,
    selectedOptions === undefined ? {} : selectedOptions,
  )
  report(optionProblem)
  if (
    def.capability === 'audio.transcribe' &&
    spec?.transcriptionLanguage === false &&
    String(effective.language ?? '').trim()
  )
    report(`${spec.title} 不支持单独指定识别语言，请清空「语言」或换用支持指定语言的模型`)
  if (
    def.capability === 'video.generate' &&
    effective.resolution &&
    limits?.resolutions?.length &&
    !limits.resolutions.includes(String(effective.resolution))
  )
    report(
      `${spec?.title ?? '当前模型'} 不支持分辨率 ${String(effective.resolution)}；请选择 ${limits.resolutions.join('、')}，或使用默认分辨率`,
    )
  if (def.capability === 'image.generate' && spec) {
    const issue = imageModelProblem(
      spec,
      { ...effective, options: selectedModelOptions(effective) },
      inputs.references?.length ?? 0,
    )
    report(issue)
  }
  // 对话模型不支持看图：图送进去也读不出来，直接挡住，别让人以为模型看了图
  if (
    def.capability === 'text.chat' &&
    spec &&
    !spec.features?.includes('vision') &&
    (inputs.images?.length ?? 0) > 0
  )
    report('当前对话模型不支持看图，请换支持图片的模型或断开图片输入')
  report(structuredOutputProblem(spec, el.nodeType))
  // 模型声明的参数范围：前端提交前按模型收窄表单，走 Agent / MCP / 批量或分镜展开时
  // 参数没经过前端，越界值会直达平台，这里按同一份声明再挡一次
  if (
    spec &&
    (def.capability === 'video.generate' ||
      def.capability === 'audio.music' ||
      def.capability === 'audio.sfx' ||
      def.capability === 'audio.speech' ||
      def.capability === 'image.edit')
  ) {
    const issue = modelParamsProblem(spec, def.capability, effective)
    report(issue)
  }
  if (def.capability === 'audio.speech') {
    const check = speechVoice(String(effective.model ?? ''), voiceOf(effective), {
      spec,
      models: host.models('audio.speech'),
      providerTitle: (provider) => host.registry.providers.get(provider)?.def.title,
    })
    report(check.problem)
    if (check.notice && !notices.some((n) => n.code === 'voice_unverified'))
      notices.push({ code: 'voice_unverified', message: check.notice })
    const model = String(effective.model ?? '')
    const options = effective.options as Record<string, Record<string, unknown>> | undefined
    try {
      if (!optionProblem)
        speechDirection(model, String(effective.instruction ?? ''), options?.[model] ?? {}, spec)
    } catch (err) {
      if (!(err instanceof ProviderError) || err.code !== 'invalid_input') throw err
      report(err.message)
    }
  }
  if (def.capability === 'video.generate') {
    const images = inputs.images?.length ?? 0
    const videos = inputs.videos?.length ?? 0
    const audios = inputs.audios?.length ?? 0
    const mode = String(effective.mode ?? 'text') as VideoMode
    const problem = videoModeProblem(mode, mode === 'reference' ? images + videos + audios : images)
    report(problem)
    if (spec) {
      const prompt = [
        String(effective.prompt ?? ''),
        ...(inputs.prompt ?? []).flatMap((v) => (v.type === 'text' ? [v.text] : [])),
      ].join('\n')
      const issue = videoModelProblem(
        spec,
        effective,
        { image: images, video: videos, audio: audios },
        prompt,
      )
      report(issue)
    }
    if (mode === 'reference' && limits?.references && images > limits.references.max)
      report(`当前模型最多支持 ${limits.references.max} 张参考图，现在连了 ${images} 张`)
    if (videos && videos <= (limits?.referenceMedia?.video ?? 0))
      report(host.referenceVideoProblem(String(effective.model ?? '').split(':')[0]!))
    if (mode !== 'reference' && (videos || audios)) report('视频和音频参考需要选择多模态参考模式')
    // @ 引用的视频 / 音频已在 mentions 里按名额取舍过；这里只剩节点自己连进来的素材，
    // 超名额时说清楚是哪种素材、超了多少。
    for (const [kind, label, count] of [
      ['video', '视频', videos],
      ['audio', '音频', audios],
    ] as const) {
      const limit = limits?.referenceMedia?.[kind] ?? 0
      if (count > limit)
        report(
          limit > 0
            ? `当前模型最多支持 ${limit} 段参考${label}，现在连了 ${count} 段`
            : `当前模型不支持参考${label}`,
        )
    }
  }
  if (def.capability === 'image.process') {
    const op = effective.operation as 'upscale' | 'outpaint' | 'cutout'
    if (!limits?.imageOperations?.includes(op))
      report(
        `${spec?.title ?? '当前模型'} 不支持「${IMAGE_OPERATION_LABELS[op] ?? String(op)}」，请更换模型`,
      )
    if (inputs.image?.filter((v) => v.type === 'image').length !== 1)
      report('图片精修需要连入一张原图')
    if (spec) report(imageProcessProblem(spec, effective))
  }
}
