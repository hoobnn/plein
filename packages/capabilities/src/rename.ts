import { type PleinDoc, ReadOnlyDocError, setParams, updateElement } from '@plein/doc'
import {
  findMentions,
  createMentionIndex,
  type MentionIndex,
  type MentionTarget,
  isAiAnalysisType,
  AiSceneRequest,
  AiSummaryRequest,
  AiDraftOrigin,
} from '@plein/nodes'
import { boundReferenceTokens, referenceBindings } from '@plein/plugin-sdk'
import { mentionTargetsIn } from './story/nodes'
import { referenceAlias, referencePortLabel } from './reference-alias'
import { resolveShotAsset } from './story/bindings'

/** 名称与当前可编辑引用作为一次操作写入；历史结果与文件本体不参与改名。 */
export function renameElement(doc: PleinDoc, id: string, value: string) {
  return prepareRename(doc, id, value)()
}

/** 组合编辑先按即将写入的正文和参数计算整套改名，验证无冲突后在同一次同步调用中落盘。 */
export function prepareRename(
  doc: PleinDoc,
  id: string,
  value: string,
  pending?: { params?: Record<string, unknown>; text?: string },
) {
  if (doc.readOnly) throw new ReadOnlyDocError()
  const element = doc.get(id)
  if (!element) throw new Error('节点已删除，无法重命名')
  const name = value.trim()
  if (!name || name.length > 200 || /[\r\n@]/.test(name))
    throw new Error('名称需为 1–200 个字符，不能包含换行或 @')
  if (element.name === name) return () => ({ references: 0, elements: 0, ids: [] as string[] })
  const before = createMentionIndex(mentionTargetsIn(doc))
  // 无名素材第一次命名也会加入候选集，影响原有同名引用和最长前缀匹配。
  const after = createMentionIndex(mentionTargetsIn(doc, { id, name }))
  const all = [...doc.elements()]
  let named: MentionIndex | undefined
  const referenceName = (source: string) => {
    named ??= createMentionIndex(
      all.map((el) => ({
        id: el.id,
        name: el.id === id ? name : el.name?.trim() || '参考素材',
      })),
    )
    const target = named.byId.get(source)
    return target ? tokenFor(target, named).slice(1) : undefined
  }
  let references = 0
  const patches: Array<{ id: string; params: Record<string, unknown> }> = []
  const texts: Array<{ id: string; edits: Edit[] }> = []
  for (const original of all) {
    const el =
      original.id === id && pending
        ? {
            ...original,
            params: { ...original.params, ...pending.params },
            text: pending.text ?? original.text,
          }
        : original
    // 已固化的执行输入、剪辑字幕与来源记录属于历史证据。
    if (
      el.nodeType === 'plein/delivery-check' ||
      el.nodeType === 'plein/sequence' ||
      (el.params?.aiDraftOrigin && AiDraftOrigin.safeParse(el.params.aiDraftOrigin).success) ||
      (isAiAnalysisType(el.nodeType) &&
        (AiSceneRequest.safeParse(el.params?.request).success ||
          AiSummaryRequest.safeParse(el.params?.request).success))
    )
      continue
    const params = el.params ?? {}
    const bindings = referenceBindings(params)
    const aliases = new Map<string, string>()
    for (const [alias, binding] of Object.entries(bindings)) {
      if (!binding.source || !binding.assetId) continue
      const base = referenceName(binding.source)
      // 非默认输出口（如视频的尾帧）别名带端口后缀，改名后仍要和视频本体区分开；
      // 端口别名走和绑定同步一致的全局去重，撞车时补序号，不与已有别名同名。
      const port = base ? referencePortLabel(doc, binding.source, binding.sourcePort) : undefined
      const next =
        base && (port ? (referenceAlias(doc, binding, { id, name }) ?? `${base}·${port}`) : base)
      const source = doc.get(binding.source)
      const peersChanged =
        source && (element.name?.trim() === source.name?.trim() || name === source.name?.trim())
      // 旧编号有独立的身份协议，保留原样；名称绑定跟随来源与同名消歧序号。
      if (
        next &&
        (binding.source === id || peersChanged) &&
        (!/^(image|video|audio)[1-9]\d*$/.test(alias) ||
          Object.keys(params).some((key) =>
            key.startsWith(`referenceNameBinding:${encodeURIComponent(alias)}:`),
          ))
      )
        aliases.set(alias, next)
    }
    const rewrite = (text: string) => {
      const edits = editsFor(text, before, after, params, aliases, el.id)
      references += edits.length
      return applyEdits(text, edits)
    }
    const next: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(params)) {
      if (key.startsWith('referenceNameBinding:')) {
        let alias: string
        try {
          alias = decodeURIComponent(key.slice('referenceNameBinding:'.length).split(':')[0]!)
        } catch {
          continue
        }
        const replacement = aliases.get(alias)
        if (replacement && replacement !== alias) {
          next[key] = undefined
          next[
            `referenceNameBinding:${encodeURIComponent(replacement)}:${key.slice(key.indexOf(':', 'referenceNameBinding:'.length) + 1)}`
          ] = value
        }
      } else if (key === 'referenceBindings' && value && typeof value === 'object') {
        const migrated = Object.fromEntries(
          Object.entries(value).map(([alias, binding]) => [aliases.get(alias) ?? alias, binding]),
        )
        if (JSON.stringify(migrated) !== JSON.stringify(value)) next[key] = migrated
      } else if (key === 'shots' && Array.isArray(value)) {
        next[key] = value.map((shot) => {
          if (!shot || typeof shot !== 'object') return shot
          const row = shot as Record<string, unknown>
          const assetBindings = {
            ...(row.assetBindings as Record<string, { elementId?: string }> | undefined),
          }
          const renameAsset = (old: string, binding?: { elementId?: string }) =>
            resolveShotAsset(doc, old, binding)?.id === id ? name : old
          const characters = Array.isArray(row.characters)
            ? row.characters.map((old) => {
                if (typeof old !== 'string') return old
                const renamed = renameAsset(old, assetBindings[old])
                if (renamed !== old) {
                  if (
                    (assetBindings[renamed] && assetBindings[renamed]?.elementId !== id) ||
                    ((row.characters as unknown[]).includes(renamed) &&
                      resolveShotAsset(doc, renamed, assetBindings[renamed])?.id !== id)
                  )
                    throw new Error(`分镜中已有另一个「${name}」，请使用不同的名称`)
                  assetBindings[renamed] = { ...assetBindings[old], elementId: id }
                  delete assetBindings[old]
                  references++
                }
                return renamed
              })
            : row.characters
          const dialogue = Array.isArray(row.dialogue)
            ? row.dialogue.map((line) => {
                if (!line || typeof line !== 'object') return line
                const entry = line as Record<string, unknown>
                if (typeof entry.character !== 'string') return line
                const renamed = renameAsset(
                  entry.character,
                  (entry.speaker ??
                    (row.assetBindings as Record<string, unknown> | undefined)?.[
                      entry.character
                    ]) as { elementId?: string } | undefined,
                )
                if (renamed === entry.character) return line
                references++
                return {
                  ...entry,
                  character: renamed,
                  speaker: { ...(entry.speaker as object), elementId: id },
                }
              })
            : row.dialogue
          // 仅用于显式绑定或对白的资产，也可能不在出场列表里。
          for (const [old, binding] of Object.entries(
            (row.assetBindings ?? {}) as Record<string, { elementId?: string }>,
          )) {
            if (old === name || !assetBindings[old] || renameAsset(old, binding) === old) continue
            if (assetBindings[name] && assetBindings[name]?.elementId !== id)
              throw new Error(`分镜中已有另一个「${name}」，请使用不同的名称`)
            assetBindings[name] = { ...binding, elementId: id }
            delete assetBindings[old]
            references++
          }
          return rewriteValue(
            {
              ...row,
              characters,
              dialogue,
              ...(row.assetBindings || Object.keys(assetBindings).length ? { assetBindings } : {}),
            },
            rewrite,
          )
        })
      } else {
        const rewritten = rewriteValue(value, rewrite, key)
        if (JSON.stringify(rewritten) !== JSON.stringify(value)) next[key] = rewritten
      }
    }
    if (Object.keys(next).some((key) => JSON.stringify(next[key]) !== JSON.stringify(params[key])))
      patches.push({ id: el.id, params: next })
    if (typeof el.text === 'string') {
      const edits = editsFor(el.text, before, after, {}, new Map())
      if (edits.length) {
        references += edits.length
        texts.push({ id: el.id, edits })
      }
    }
  }
  return () => {
    doc.undo.stopCapturing()
    doc.ydoc.transact(() => {
      updateElement(doc, id, { name })
      for (const patch of patches) setParams(doc, patch.id, patch.params)
      for (const item of texts) {
        const text = doc.getText(item.id)
        for (const edit of item.edits.toReversed()) {
          text?.delete(edit.start, edit.end - edit.start)
          text?.insert(edit.start, edit.value)
        }
      }
    }, doc.origin)
    doc.undo.stopCapturing()
    const ids = [...new Set([...patches, ...texts].map((p) => p.id))]
    return { references, elements: ids.length, ids }
  }
}

interface Edit {
  start: number
  end: number
  value: string
}
function peersOf(index: MentionIndex, name: string, excludeId?: string) {
  const list = index.byName.get(name) ?? []
  return excludeId === undefined ? list : list.filter((t) => t.id !== excludeId)
}
function tokenFor(target: MentionTarget, index: MentionIndex, excludeId?: string, force = false) {
  const peers = peersOf(index, target.name, excludeId)
  const number =
    force || peers.length > 1 ? '#' + (peers.findIndex((t) => t.id === target.id) + 1) : ''
  return '@' + target.name + number
}
function tokenEnd(text: string, start: number, name: string) {
  const end = start + 1 + name.length
  return end + (text.slice(end).match(/^#\d{1,3}/)?.[0].length ?? 0)
}
type ReferenceEdit = Edit & { target?: MentionTarget; alias?: string }

function editsFor(
  text: string,
  before: MentionIndex,
  after: MentionIndex,
  params: Record<string, unknown>,
  aliases: Map<string, string>,
  excludeId?: string,
): Edit[] {
  if (!text.includes('@')) return []
  const bound = boundReferenceTokens(text, params)
  const edits: ReferenceEdit[] = bound.map(({ start, end, name }) => {
    const alias = aliases.get(name) ?? name
    return { start, end, value: '@' + alias, alias }
  })
  for (const mention of findMentions(text, before, excludeId)) {
    if (bound.some((t) => t.start <= mention.start && t.end > mention.start)) continue
    const target = mention.id ? after.byId.get(mention.id) : undefined
    const { start, name } = mention
    const end = tokenEnd(text, start, name)
    // 原先未消歧或越界的引用不能在改名后意外指向另一张卡。
    const value = target
      ? tokenFor(target, after, excludeId)
      : mention.ids.join() !==
          peersOf(after, name, excludeId)
            .map((t) => t.id)
            .join()
        ? '@' + name + '#0'
        : text.slice(start, end)
    edits.push({ start, end, value, target })
  }
  if (!edits.length) return []
  edits.sort((a, b) => a.start - b.start)
  const nextBindings = aliases.size
    ? {
        referenceBindings: Object.fromEntries(
          Object.entries(referenceBindings(params)).map(([key, binding]) => [
            aliases.get(key) ?? key,
            binding,
          ]),
        ),
      }
    : params
  // 即使原 token 没变，新的更长名字也可能吞掉相邻文字。对最终文本重新解析，
  // 有冲突时为唯一目标补 #1；序号与后文仍无法分开时，在写任何字段前拒绝。
  for (let pass = 0; pass < 2; pass++) {
    const changed = edits.filter((e) => text.slice(e.start, e.end) !== e.value)
    const next = applyEdits(text, changed)
    const found = new Map(findMentions(next, after, excludeId).map((m) => [m.start, m]))
    const bindings = new Map(boundReferenceTokens(next, nextBindings).map((t) => [t.start, t.name]))
    let delta = 0
    let retry = false
    for (const edit of edits) {
      const start = edit.start + delta
      delta += edit.value.length - (edit.end - edit.start)
      const actual = found.get(start)
      if (edit.alias !== undefined) {
        if (bindings.get(start) === edit.alias) continue
      } else if (
        !bindings.has(start) &&
        actual?.id === edit.target?.id &&
        (!actual?.id || tokenEnd(next, start, actual.name) === start + edit.value.length)
      ) {
        continue
      }
      if (!pass && edit.target) {
        edit.value = tokenFor(edit.target, after, excludeId, true)
        retry = true
      } else {
        throw new Error('改名会改变现有 @ 引用的目标，请换一个名称或在引用后加空格')
      }
    }
    if (!retry) return changed
  }
  throw new Error('无法同步 @ 引用')
}
function applyEdits(text: string, edits: Edit[]) {
  if (!edits.length) return text
  const parts: string[] = []
  let from = 0
  for (const edit of edits) {
    parts.push(text.slice(from, edit.start), edit.value)
    from = edit.end
  }
  return parts.join('') + text.slice(from)
}
const TEXT_KEYS =
  /^(?:.*[Pp]rompt|text|description|content|instruction|cameraMotion|emotion|lighting|sfx|line)$/
function rewriteValue(value: unknown, rewrite: (text: string) => string, key = ''): unknown {
  if (typeof value === 'string') return TEXT_KEYS.test(key) ? rewrite(value) : value
  if (Array.isArray(value)) return value.map((item) => rewriteValue(item, rewrite, key))
  if (value && typeof value === 'object') {
    if (
      [
        'legacySourceSettings',
        'subtitleTrack',
        'origin',
        'segment',
        'aiDraftOrigin',
        'request',
      ].includes(key)
    )
      return value
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, rewriteValue(v, rewrite, k)]),
    )
  }
  return value
}
