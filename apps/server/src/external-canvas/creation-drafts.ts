import { z } from 'zod'
import { ExternalTarget } from '@plein/protocol'
import type { inputs } from '../creation/workspace'
import {
  call,
  checkProject,
  jimengCreateNodeId,
  mutationSchema,
  readNodes,
} from './jimeng-canvas-client'
import { operationUuid } from './jimeng-canvas-media'
import { listCards, readNovelCard, receiptCard, save, type NovelCard } from './jimeng-novel'

export const draftRequest = ExternalTarget.extend({
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}$/),
  ratio: z.string().regex(/^\d{1,3}:\d{1,3}$/),
  items: z
    .array(
      z.object({
        key: z.string().regex(/^E\d+\/S\d+$/),
        revision: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .min(1)
    .max(16),
})
export type Options = z.infer<typeof draftRequest>
export type Plan = ReturnType<typeof inputs>
export type Source = { assetId: string; nodeId?: string }
const mismatch = () =>
  new Error('即梦现有草稿与本次输入不一致，请核对模型、提示词、时长和有序参考。未启动生成。')

export async function canvasDraft(
  o: Options,
  p: Plan,
  refs: Source[],
  operation: string,
  existing?: string | null,
) {
  const id = existing ?? jimengCreateNodeId(operation)
  const ids = refs.map((r) => r.nodeId!)
  const mode = ids.length ? 'm2v' : 't2v'
  const prompt = p.prompt.replace(
    /\{\{([^{}]+)\}\}/g,
    (_, alias: string) => '{{node:' + ids[p.refs.findIndex((r) => r.alias === alias)] + '}}',
  )
  // The official CLI resolves placeholders in order of first use, then unused --ref flags.
  const ordered = [
    ...new Set([...Array.from(prompt.matchAll(/\{\{node:([^{}]+)\}\}/g), (m) => m[1]!), ...ids]),
  ]
  let [node] = await readNodes(o.target, [id], undefined, true)
  const reused = !!node
  if (!node) {
    if (existing) throw new Error('已装配的即梦镜头被移除，请核对')
    const result = mutationSchema.parse(
      await call([
        'node',
        'create',
        'video',
        '--project-id',
        o.target,
        '--node-id',
        id,
        '--update-id',
        operation,
        '--title',
        p.key,
        '--mode',
        mode,
        '--model',
        o.model,
        '--ratio',
        o.ratio,
        '--duration',
        String(p.duration),
        '--prompt',
        prompt,
        ...ordered.flatMap((r) => ['--ref', 'node:' + r]),
      ]),
    )
    checkProject(result.node.projectId, o.target)
    if (result.node.nodeId !== id) throw mismatch()
    ;[node] = await readNodes(o.target, [id])
  }
  const g = node?.generation
  const saved = z
    .array(z.object({ kind: z.literal('node'), id: z.string() }))
    .parse(g?.references ?? [])
  if (
    node?.type !== 'video' ||
    g?.prompt !== prompt ||
    g.mode !== mode ||
    g.model !== o.model ||
    g.ratio !== o.ratio ||
    g.durationSeconds !== p.duration ||
    JSON.stringify(saved.map((r) => r.id)) !== JSON.stringify(ordered)
  )
    throw mismatch()
  return { remoteId: id, reused, text: prompt }
}

export async function novelDraft(o: Options, p: Plan, refs: Source[], existing?: string | null) {
  const matches = (await listCards(o.target)).cards.filter((c) => c.key === p.key)
  if (matches.length > 1 || (existing && matches[0]?.nodeId !== existing)) throw mismatch()
  const resources = refs.map((r) => 'resource:' + r.assetId)
  let node: NovelCard | undefined = matches[0]
  const reused = !!node
  if (!node) {
    const args = [
      'node',
      'create',
      '--type',
      'video',
      '--key',
      p.key,
      '--name',
      p.key,
      '--model',
      o.model,
      '--param',
      'duration=' + p.duration,
      '--param',
      'ratio=' + o.ratio,
      ...p.refs.flatMap((r, i) => ['--ref', r.alias + '=' + resources[i]]),
    ]
    const receipt = receiptCard(await save(o.target, args, {}, p.prompt))
    node = (await readNovelCard(o.target, receipt.nodeId)).card
  }
  const g = node.config.generation
  const saved = z
    .array(z.object({ name: z.string(), ref: z.string(), usage: z.literal('reference').nullish() }))
    .parse(g?.references ?? [])
  if (
    node.type !== 'video' ||
    node.key !== p.key ||
    g?.prompt !== p.prompt ||
    g.duration !== p.duration ||
    g.ratio !== o.ratio ||
    g.modelId !== o.model ||
    saved.length !== refs.length ||
    saved.some((r, i) => r.ref !== resources[i] || r.name !== p.refs[i]?.alias)
  )
    throw mismatch()
  return { remoteId: node.nodeId, reused, text: p.prompt }
}

export function draftOperation(canvas: string, target: string, key: string) {
  return operationUuid(JSON.stringify([canvas, target, key]), 'creation-video')
}
