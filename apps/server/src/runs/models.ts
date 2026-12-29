import { type PleinDoc, setParams, SYSTEM_ORIGIN } from '@plein/doc'
import { describeNode, modelParamOf, nodeKey, parseModelRef } from '@plein/plugin-sdk'
import type { PluginHost } from '../plugins/host'

/**
 * 以前模型留空的节点运行时由服务端自动选模型，现在必须选定：打开画布时把空的模型补成该能力的默认模型。
 * 没有默认模型的留空，节点上提示去选。返回补上的节点数
 */
export function fillModels(doc: PleinDoc, host: PluginHost): number {
  if (doc.readOnly) return 0
  const keys = new Map<string, string | undefined>()
  const patches: Array<[string, Record<string, string>]> = []
  for (const el of doc.elements()) {
    if (el.kind !== 'node' || !el.nodeType) continue
    const entry = host.registry.nodeForRun(el.nodeType, el.nodeVersion)
    const cap = entry?.def.capability
    if (!entry || !cap) continue
    const id = nodeKey(el.nodeType, entry.def.version)
    if (!keys.has(id)) keys.set(id, modelParamOf(describeNode(entry.def, entry.plugin)))
    const key = keys.get(id)
    if (!key || el.params?.[key]) continue
    const ref = host.defaultModel(cap)
    if (ref) patches.push([el.id, { [key]: ref }])
  }
  if (patches.length)
    doc.ydoc.transact(() => {
      for (const [id, p] of patches) setParams(doc, id, p)
    }, SYSTEM_ORIGIN)
  return patches.length
}

/** 不自动替换画布上已选的模型，包括已停用或下架的模型。 */
export function modelEntry(host: PluginHost, model: unknown) {
  const ref = typeof model === 'string' && parseModelRef(model)
  if (!ref) return
  const entry = host.registry.providers.get(ref.provider)
  const spec = entry?.def.models.find((m) => m.id === ref.model)
  return { provider: ref.provider, entry, spec }
}
