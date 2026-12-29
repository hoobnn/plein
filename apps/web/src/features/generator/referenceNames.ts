import { referenceAlias } from '@plein/capabilities'
import { elementPorts, type PleinDoc, setParam, setParams } from '@plein/doc'
import { boundReferenceTokens, referenceBindings, type ReferenceIdentity } from '@plein/plugin-sdk'

/**
 * 名称重复时按元素 id 消歧，非默认输出口再加「·端口名」，
 * 顺序不随连线、结果或插入顺序变化。
 */
export function referenceName(doc: PleinDoc, item: ReferenceIdentity) {
  return referenceAlias(doc, item) ?? '参考素材'
}

function namedBinding(name: string, item: ReferenceIdentity) {
  return {
    [`referenceNameBinding:${encodeURIComponent(name)}:${item.source ?? item.assetId}`]: {
      type: item.type,
      assetId: item.assetId,
      ...(item.source ? { source: item.source } : {}),
      ...(item.sourcePort ? { sourcePort: item.sourcePort } : {}),
    },
  }
}

export function bindReferenceName(
  doc: PleinDoc,
  nodeId: string,
  item: ReferenceIdentity,
  /** 非编号能力沿用普通 @ 语法时，用可引用目标集合算出的名字绑定。 */
  explicitName?: string,
) {
  const name = explicitName ?? referenceName(doc, item)
  setParams(doc, nodeId, namedBinding(name, item))
  return name
}

function sameIdentity(a: ReferenceIdentity, b: ReferenceIdentity) {
  return (
    a.type === b.type &&
    a.source === b.source &&
    a.sourcePort === b.sourcePort &&
    a.assetId === b.assetId
  )
}

/** 旧编号改为当前来源名称。先验证整段正文和所有绑定，再一次写入，歧义时保留原文。 */
export function migrateReferenceNames(
  doc: PleinDoc,
  nodeId: string,
  current: ReferenceIdentity[],
  removeMissing = true,
) {
  const el = doc.get(nodeId)
  if (!el) return
  const prompt = String(el.params?.prompt ?? '')
  if (!/@(?:image|video|audio)[1-9]/.test(prompt)) return
  const bindings = referenceBindings(el.params)
  const patch: Record<string, unknown> = {}
  const names = new Map<string, ReferenceIdentity>()
  const replacements = new Map<string, string>()
  const tokens = boundReferenceTokens(prompt, el.params)
  let next = prompt
  for (const token of [...tokens].reverse()) {
    if (!/^(image|video|audio)[1-9]\d*$/.test(token.name)) continue
    if (
      Object.keys(el.params ?? {}).some((key) =>
        key.startsWith(`referenceNameBinding:${encodeURIComponent(token.name)}:`),
      )
    )
      continue
    const binding = bindings[token.name]
    if (!binding || !binding.assetId) continue
    const candidates = current.filter(
      (item) =>
        item.type === binding.type &&
        (!binding.sourcePort || item.sourcePort === binding.sourcePort) &&
        (binding.source ? item.source === binding.source : item.assetId === binding.assetId),
    )
    // 连线和预览可能同时提供同一份素材。不同输出口或不同素材不得按顺序猜测。
    const item = candidates[0]
    if (item && candidates.some((candidate) => !sameIdentity(item, candidate))) return
    if (!item && (!removeMissing || !binding.source || doc.has(binding.source))) continue
    const name = item ? referenceName(doc, item) : ''
    if (item) {
      const prior = names.get(name) ?? bindings[name]
      if (prior && !sameIdentity(prior, item)) return
      names.set(name, item)
      Object.assign(patch, namedBinding(name, item))
    }
    replacements.set(token.name, name)
    const replacement = name ? `@${name}` : ''
    next = next.slice(0, token.start) + replacement + next.slice(token.end)
  }
  if (next === prompt) return
  const params = { ...el.params, ...patch }
  const saved = referenceBindings(params)
  for (const [name, item] of names) {
    if (!saved[name] || !sameIdentity(saved[name], item)) return
  }
  // 避免新别名与正文中的其他 @ 字样粘连，额外绑定或吞掉原有引用。
  const expected = tokens.map((token) => replacements.get(token.name) ?? token.name).filter(Boolean)
  const actual = boundReferenceTokens(next, params)
  if (actual.length !== expected.length || actual.some((token, i) => token.name !== expected[i]))
    return
  setParams(doc, nodeId, { ...patch, prompt: next })
}

/** 用户明确替换槽位时，让正文引用跟着替换；与连线一起撤销。 */
export function replaceReferenceName(
  doc: PleinDoc,
  nodeId: string,
  oldSource: string,
  item: ReferenceIdentity,
  /** 被替换的那条连线读的是哪个输出口；旧绑定没记录端口时按媒体类型判断。 */
  oldSourcePort?: string,
) {
  const oldType = outputKind(doc, oldSource, oldSourcePort)
  const el = doc.get(nodeId)
  if (!el) return
  const bindings = referenceBindings(el.params)
  const prompt = String(el.params?.prompt ?? '')
  const tokens = boundReferenceTokens(prompt, el.params)
  const old = doc.get(oldSource)
  // 兼容尚未建立名称绑定的普通图片 @ 引用。
  if (old?.name) {
    const oldName = referenceName(doc, {
      type: item.type,
      source: oldSource,
      assetId: old.assetId ?? '',
    })
    const plain = boundReferenceTokens(prompt, {
      referenceBindings: {
        [oldName]: { type: item.type, assetId: old.assetId ?? '', source: oldSource },
      },
    })
    for (const token of plain) if (!tokens.some((t) => t.start === token.start)) tokens.push(token)
    bindings[oldName] ??= { type: item.type, assetId: old.assetId ?? '', source: oldSource }
  }
  let next = prompt
  for (const token of tokens.sort((a, b) => b.start - a.start)) {
    if (!bindingIsOutput(bindings[token.name], oldSource, oldSourcePort, oldType)) continue
    const name = bindReferenceName(doc, nodeId, item)
    next = next.slice(0, token.start) + `@${name}` + next.slice(token.end)
  }
  if (next !== prompt) setParam(doc, nodeId, 'prompt', next)
  // 换掉来源后，旧来源这一路的绑定就是残留数据：一起清掉，同源其他输出口保留。
  clearSourceBindings(doc, nodeId, oldSource, oldSourcePort)
}

/** 清掉指向某个来源（或它某个输出口）的绑定（名称绑定、旧编号绑定都算）。 */
export function clearSourceBindings(
  doc: PleinDoc,
  nodeId: string,
  source: string,
  sourcePort?: string,
) {
  const el = doc.get(nodeId)
  if (!el?.params) return
  const oldType = outputKind(doc, source, sourcePort)
  const matches = (key: string, value: unknown) => {
    if (bindingSource(key, value) !== source) return false
    return bindingIsOutput(bindingOf(value), source, sourcePort, oldType)
  }
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(el.params)) {
    if (key === 'referenceBindings') continue
    if (matches(key, value)) patch[key] = undefined
  }
  const nested = el.params.referenceBindings
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const entries = Object.entries(nested as Record<string, unknown>)
    const kept = entries.filter(([key, value]) => !matches(key, value))
    if (kept.length !== entries.length) patch.referenceBindings = Object.fromEntries(kept)
  }
  if (Object.keys(patch).length) setParams(doc, nodeId, patch)
}

/** 一条绑定是不是某个输出口：新绑定看 sourcePort，旧绑定按媒体类型区分同源不同口。 */
function bindingIsOutput(
  binding: ReferenceIdentity | undefined,
  source: string,
  sourcePort: string | undefined,
  oldType: ReferenceIdentity['type'] | undefined,
) {
  if (!binding || binding.source !== source) return false
  if (!sourcePort) return true
  if (binding.sourcePort) return binding.sourcePort === sourcePort
  return !oldType || binding.type === oldType
}

/** 输出口的媒体类型；来源或端口不存在时返回 undefined。 */
function outputKind(doc: PleinDoc, source: string, sourcePort?: string) {
  if (!sourcePort) return undefined
  const el = doc.get(source)
  const port = el ? elementPorts(el)?.outputs.find((item) => item.id === sourcePort) : undefined
  const type = port?.type
  return type === 'image' || type === 'video' || type === 'audio' ? type : undefined
}

function bindingOf(value: unknown): ReferenceIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const item = value as Partial<ReferenceIdentity>
  if (item.type !== 'image' && item.type !== 'video' && item.type !== 'audio') return undefined
  return {
    type: item.type,
    assetId: typeof item.assetId === 'string' ? item.assetId : '',
    ...(typeof item.source === 'string' ? { source: item.source } : {}),
    ...(typeof item.sourcePort === 'string' ? { sourcePort: item.sourcePort } : {}),
  }
}

/** 一条绑定指向哪个来源元素；旧编号绑定从键名里取。 */
function bindingSource(key: string, value: unknown): string | undefined {
  const named = key.startsWith('referenceNameBinding:')
  const legacy = key.startsWith('referenceBinding:')
  const numbered = /^(image|video|audio)[1-9]\d*(?::|$)/.test(key)
  if (!named && !legacy && !numbered) return undefined
  if (value && typeof value === 'object' && 'source' in value && typeof value.source === 'string')
    return value.source
  if (named) {
    const body = key.slice('referenceNameBinding:'.length)
    return body.slice(body.lastIndexOf(':') + 1) || undefined
  }
  if (legacy) return key.slice('referenceBinding:'.length).split(':')[1] || undefined
  return undefined
}
