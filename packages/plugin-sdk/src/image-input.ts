export { imageLimits, imageModelProblem, type ImageParams, imageProcessProblem } from 'modelbay'

/**
 * 节点把每个模型的专属参数按模型引用分开保存（`params.options[ref]`），换模型不会丢。
 * modelbay 只接收当前模型的一份平铺选项，这里取出来；不修改任何历史值。
 */
export function selectedModelOptions(params: Record<string, unknown>): Record<string, unknown> {
  const options = params.options
  const value =
    options && typeof options === 'object' && !Array.isArray(options)
      ? (options as Record<string, unknown>)[String(params.model)]
      : undefined
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
