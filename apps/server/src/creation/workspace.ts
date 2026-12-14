import {
  connect,
  createElement,
  currentResult,
  inputEdges,
  removeEdges,
  setParam,
  addResults,
  type CanvasElement,
  type PleinDoc,
} from '@plein/doc'
import type { Asset } from '@plein/protocol'
import { z } from 'zod'
import { importCard, localCard, writeCardText } from '../external-canvas/elements'
import { canonicalHash, sha256 } from '../hash'
import { reference, type Entry } from './directory'

const metadata = z.object({
  workspace: z.string(),
  key: z.string(),
  kind: z.enum(['image', 'text', 'video']),
  baseline: z.string(),
  refs: z.array(reference),
  duration: z.number().positive().optional(),
  sources: z.array(z.string()),
})
const idFor = (key: string) => 'el_creation_' + sha256(key)
const binding = (el: CanvasElement) => {
  const info = metadata.safeParse(el.params?.creationSource)
  if (info.success && el.id === idFor(info.data.key) && localCard(el)?.kind === info.data.kind)
    return info.data
}
export function lookup(doc: PleinDoc, key: string) {
  const el = doc.get(idFor(key))
  if (!el || !binding(el)) throw new Error('找不到创作节点 ' + key)
  return el
}
function imageSources(doc: PleinDoc, el: CanvasElement) {
  return inputEdges(doc, el.id, 'images').map((e) => e.from[0])
}
function selected(el: CanvasElement) {
  const v = currentResult(el)?.value
  return v?.type === 'image' || v?.type === 'video' ? v.assetId : undefined
}
export function attach(doc: PleinDoc, el: CanvasElement, asset: Asset, canvasId: string) {
  const port = el.ports?.outputs[0]
  if (el.locked || !port || asset.kind === 'file' || asset.kind !== port.type)
    throw new Error('节点已锁定或素材类型不符 ' + el.name)
  const results = el.results ?? []
  if (results.some((r) => 'assetId' in r.value && r.value.assetId === asset.id)) return false
  const id = 'external_' + sha256(el.id + '/' + asset.id)
  addResults(
    doc,
    el.id,
    [
      {
        id,
        port: port.id,
        at: Date.now(),
        runId: id,
        value: { type: asset.kind, assetId: asset.id, mime: asset.mime },
      },
    ],
    { canvasId, adopt: results.length === 0 && el.adopted !== null },
  )
  return true
}

export function merge(
  doc: PleinDoc,
  root: string,
  entries: Entry[],
  assets: Map<string, Asset>,
  canvasId: string,
) {
  if (doc.readOnly) throw new Error('画布只读')
  const workspace = sha256(root)
  const conflicts: string[] = []
  const active = new Set(entries.map((e) => e.key))
  const images = new Set(entries.filter((e) => e.kind === 'image').map((e) => e.key))
  const removed: string[] = []
  let right = 0
  for (const el of doc.elements()) {
    const meta = binding(el)
    if (meta && meta.workspace !== workspace) throw new Error('画布已关联另一创作目录，请另建画布')
    if (meta && !active.has(meta.key)) removed.push(meta.key)
    right = Math.max(right, el.x + el.w + 80)
  }
  let created = 0,
    updated = 0,
    attached = 0
  const columns = { text: 0, image: 1, video: 2 }
  const top = [0, 0, 0]
  const rows = entries.map((e) => {
    const id = idFor(e.key)
    const old = doc.get(id)
    const previous = old && binding(old)
    if (old && (!previous || previous.kind !== e.kind)) throw new Error('节点身份冲突 ' + e.key)
    const sources = [...new Set(e.refs.filter((r) => images.has(r.key)).map((r) => idFor(r.key)))]
    const info = {
      workspace,
      key: e.key,
      kind: e.kind,
      baseline: sha256(e.text),
      refs: e.refs,
      sources,
      ...(e.duration ? { duration: e.duration } : {}),
    }
    const text = old ? localCard(old)!.text : ''
    const changed = old && previous && sha256(text) !== previous.baseline && text !== e.text
    const manualWires =
      old && previous && canonicalHash(imageSources(doc, old)) !== canonicalHash(previous.sources)
    const skip = !!(old?.locked || manualWires || changed)
    if (skip) conflicts.push(e.key)
    return { e, id, old, previous, info, skip }
  })
  doc.ydoc.transact(() => {
    for (const { e, id, old, previous, info, skip } of rows) {
      if (skip) continue
      if (!old) {
        const el = importCard(e.kind, { title: e.key, text: e.text })
        const col = columns[e.kind]
        createElement(doc, {
          ...el,
          id,
          x: right + col * 600,
          y: top[col]!,
          params: { ...el.params, creationSource: info },
        })
        top[col] = top[col]! + Math.max(440, el.h + 80)
        created++
      } else if (canonicalHash(info) !== canonicalHash(previous)) {
        if (localCard(old)!.text !== e.text) writeCardText(doc, old, e.text)
        setParam(doc, id, 'creationSource', info)
        updated++
      }
      const asset = assets.get(e.key)
      if (asset && attach(doc, doc.get(id)!, asset, canvasId)) attached++
    }
    for (const { e, id, info, previous, skip } of rows) {
      if (
        skip ||
        e.kind !== 'video' ||
        canonicalHash(info.sources) === canonicalHash(previous?.sources ?? [])
      )
        continue
      removeEdges(
        doc,
        inputEdges(doc, id, 'images').map((edge) => edge.id),
      )
      for (const source of info.sources) connect(doc, [source, 'images'], [id, 'images'])
      setParam(doc, id, 'mode', info.sources.length ? 'reference' : 'text')
    }
  }, doc.origin)
  return { created, updated, attached, conflicts, removed }
}

export function inputs(doc: PleinDoc, key: string) {
  const el = lookup(doc, key)
  const meta = binding(el)!
  const prompt = localCard(el)!.text
  const refs = meta.refs.map((r) => {
    const source = doc.get(idFor(r.key))
    return {
      ...r,
      assetId:
        source && meta.sources.includes(source.id) && binding(source)?.kind === 'image'
          ? selected(source)
          : undefined,
    }
  })
  const issues = refs.filter((r) => !r.assetId).map((r) => '缺少采用图 ' + r.key)
  for (const m of prompt.matchAll(/\{\{([^{}]+)\}\}/g))
    if (!refs.some((r) => r.alias === m[1])) issues.push('未绑定别名 ' + m[1])
  if (prompt.includes('<<') || !prompt.trim()) issues.push('提示词未完成')
  if (canonicalHash(meta.sources) !== canonicalHash(imageSources(doc, el)))
    issues.push('画布连线与目录参考不符')
  if (
    meta.kind === 'video' &&
    Array.from(doc.edges()).some((e) => e.to[0] === el.id && e.to[1] !== 'images')
  )
    issues.push('存在未纳入目录的输入')
  if (meta.kind === 'video' && !Number.isInteger(meta.duration)) issues.push('分镜表需要正整数秒数')
  const plan = { key, element_id: el.id, kind: meta.kind, prompt, refs, duration: meta.duration }
  return {
    ...plan,
    revision: canonicalHash(plan),
    issues,
    selected: selected(el),
    candidates: el.results?.length ?? 0,
  }
}

export function status(doc: PleinDoc) {
  const items = []
  for (const el of doc.elements()) {
    const meta = binding(el)
    if (!meta) continue
    const { prompt, refs, ...summary } = inputs(doc, meta.key)
    items.push({
      ...summary,
      edited: sha256(prompt) !== meta.baseline,
      referenceCount: refs.length,
    })
  }
  return items
}
