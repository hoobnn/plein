import { ANIMATIC_TYPE, MOTION_TYPE, SEQUENCE_TYPE } from '@plein/nodes'
import { videoTaskOverrides } from '@plein/plugin-sdk'
import { canonicalHash } from '../hash'

export const V2_KEY_PREFIX = 'v2:'
/** 本地 MP4 合成的画面切点、音轨和字幕计划发生变化时升级，不影响生成素材与模型调用。 */
export const COMPOSITION_REVISION = 2
interface CacheContent {
  type?: string
  version?: number
  compositionRevision?: number
  executor?: { plugin: string; version: string }
  params: Record<string, unknown>
  inputs: Record<string, readonly unknown[]>
}
type CacheModel = { ref: string; version?: string; plugin?: string } | null

/** 冻结的序列任务与当前任务使用同一套版本前缀、模型身份与内容编码。 */
export function v2InputKey(content: CacheContent, model: CacheModel, renderer?: string) {
  return V2_KEY_PREFIX + canonicalHash({ ...content, model, renderer })
}

/** 预览、执行与候选复用共用实际输入。每个历史分支对应已持久化的任务键。 */
export function runCache(
  source: CacheContent & {
    video: boolean
    model: CacheModel
    renderer(): string
  },
) {
  const { type, version, params, model } = source
  const inputs = contentInputs(source.inputs, type === SEQUENCE_TYPE)
  const composed = type === SEQUENCE_TYPE || type === ANIMATIC_TYPE
  const material = (values: Record<string, unknown>, omit: string[], excluded = NOT_CONTENT) => ({
    type,
    version,
    ...(composed ? { compositionRevision: COMPOSITION_REVISION } : {}),
    ...(source.executor ? { executor: source.executor } : {}),
    inputs,
    params: cacheParams(values, omit, excluded),
  })
  const renderer = () =>
    type === MOTION_TYPE || (composed && params.subtitleRender === 'animated')
      ? source.renderer()
      : undefined
  const key = (omit: string[] = []) => {
    const effective = source.video ? { ...params, ...videoTaskOverrides(params) } : params
    return v2InputKey(material(effective, omit), model, renderer())
  }
  return {
    key,
    matches(stored: string, omit: string[]) {
      if (!stored.startsWith(V2_KEY_PREFIX))
        return stored === canonicalHash(material(params, omit, LEGACY_NOT_CONTENT))
      if (stored === key(omit)) return true
      if (!model) return false
      // 老画布曾将自动选择的模型名称留空；旧版归档目标计入键且不套用视频覆盖值。
      const previous = material(params, omit, PREV_NOT_CONTENT)
      if (stored === v2InputKey(previous, model, renderer())) return true
      // 留空模型的旧键无法证明使用过当前设置的专属参数。先按实际模型筛选，
      // 避免把 model 改空后又按空串提取 options，误用设置变更前的结果。
      if (previous.params.options !== undefined) return false
      const auto = { ...params, model: '', options: {} }
      return (
        stored === v2InputKey(material(auto, omit), model) ||
        stored === v2InputKey(material(auto, omit, PREV_NOT_CONTENT), model)
      )
    },
  }
}

/**
 * 计入缓存键的参数：
 * - 运行结果写回的参数（omit）不算；
 * - 模型专属参数只算所选模型那份，别的模型的设置改了不影响；
 * - 后加参数取中性值（分辨率留空、语速 1 倍、专属参数为空）时不算：加之前生成的结果不必因此重跑。
 */
const NEUTRAL: Record<string, unknown> = { resolution: '', speed: 1 }
/**
 * 不影响送进模型内容的设置：必需参考只决定怎么取舍，usedRefs 是取舍结果的描述，
 * 两者的效果都已经体现在实际输入里。角色图片归档目标只决定结果存到角色库的哪个槽位，
 * 不影响生成内容，也不算进键
 */
const LEGACY_NOT_CONTENT = new Set([
  'requiredRefs',
  'referenceImagePicks',
  'continuesFrom',
  'shotPresets',
])
const PREV_NOT_CONTENT = new Set([...LEGACY_NOT_CONTENT, 'usedRefs'])
// 参考素材用途已写进最终提示词
const NOT_CONTENT = new Set([...PREV_NOT_CONTENT, 'characterAssetTarget', 'referenceUses'])

/**
 * 缓存键里的实际输入内容。固定溯源字段（输出口、连线、候选、运行、来源画布等）
 * 只说明值从哪来，不算内容；序列按来源元素对应镜头和叠加设置，换同资产副本也要
 * 重新验证绑定，所以序列保留 source，其它节点连 source 一起不算内容。旧字幕任务
 * 重算历史键时也用这一份投影，避免两处规则走偏。
 */
export function contentInputs(
  inputs: Record<string, readonly unknown[]>,
  sequence: boolean,
): Record<string, Record<string, unknown>[]> {
  return Object.fromEntries(
    Object.entries(inputs).map(([port, values]) => [
      port,
      values.map((value) => contentInputValue(value, sequence)),
    ]),
  )
}

function contentInputValue(value: unknown, sequence: boolean): Record<string, unknown> {
  const {
    source,
    sourcePort: _p,
    edgeId: _e,
    resultId: _r,
    runId: _run,
    originCanvasId: _canvas,
    originNodeId: _node,
    sourceCanvasId: _selection,
    generationOrigin: _generation,
    ...content
  } = value as Record<string, unknown> & { originCanvasId?: string; originNodeId?: string }
  return sequence ? { source, ...content } : content
}

export function cacheParams(
  params: Record<string, unknown>,
  omit: string[] = [],
  notContent: ReadonlySet<string> = NOT_CONTENT,
) {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params)) {
    if (omit.includes(k) || notContent.has(k)) continue
    if (k in NEUTRAL && NEUTRAL[k] === v) continue
    if (k === 'options' && v && typeof v === 'object' && typeof params.model === 'string') {
      const own = (v as Record<string, Record<string, unknown> | undefined>)[params.model]
      if (own && Object.keys(own).length) out[k] = own
      continue
    }
    out[k] = v
  }
  return out
}
