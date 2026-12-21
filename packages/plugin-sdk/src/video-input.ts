import {
  type Capability,
  type ModelInfo,
  modelParamsProblem as sdkModelParamsProblem,
  videoModelProblem as sdkVideoModelProblem,
  videoTaskOverrides as sdkVideoTaskOverrides,
} from 'modelbay'
import { selectedModelOptions } from './image-input'

export {
  type ReferenceKind,
  videoReferenceProblem,
  videoReferencePrompt,
  videoReferenceTokens,
} from 'modelbay'

type NodeParams = Record<string, unknown>

/**
 * modelbay 从 `extra` 读视频专属参数，节点存在 `options[ref]`。参数类型是宽松的字典，
 * 漏掉换算不会有类型错误，所以下面三个检查只接收节点参数，在这里统一换算。
 */
const requestParams = (params: NodeParams): NodeParams => ({
  ...params,
  extra: selectedModelOptions(params),
})

/** 由任务类型接管的时长和画幅：执行、输入预览、缓存键和字段显示用同一份取值。 */
export const videoTaskOverrides = (params: NodeParams) =>
  sdkVideoTaskOverrides(requestParams(params))

/** 视频节点参数的运行前检查，浏览器和服务端共用。 */
export const videoModelProblem = (
  model: ModelInfo,
  params: NodeParams,
  ...rest: Parameters<typeof sdkVideoModelProblem> extends [unknown, unknown, ...infer R]
    ? R
    : never
) => sdkVideoModelProblem(model, requestParams(params), ...rest)

/** 时长、画幅、张数、语速等通用参数按模型声明检查。 */
export const modelParamsProblem = (model: ModelInfo, capability: Capability, params: NodeParams) =>
  sdkModelParamsProblem(model, capability, requestParams(params))
