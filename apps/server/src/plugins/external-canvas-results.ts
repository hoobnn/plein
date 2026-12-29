import { constants } from 'node:buffer'
import { readFile, readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { ProviderError, type ProviderOutput, type ProviderRequest } from '@plein/plugin-sdk'
import { mutationSchema, readNodes, type DraftNode } from '../external-canvas/jimeng-canvas-client'
import { jimengCanvasMedia } from '../external-canvas/jimeng-canvas-media'
import { validateFile } from '../external-canvas/media-files'

type Kind = 'image' | 'video' | 'audio'

export function outputKind(capability: ProviderRequest['capability']): Kind {
  if (capability === 'image.generate') return 'image'
  if (capability === 'video.generate') return 'video'
  return 'audio'
}

const mediaFiles: Record<Kind, RegExp> = {
  image: /^\.(?:png|jpe?g|webp|gif|avif)$/i,
  video: /^\.(?:mp4|mov|webm|ogv)$/i,
  audio: /^\.(?:mp3|wav|m4a|aac|flac|oga|ogg|weba)$/i,
}

/** Older pending journals do not record the requested kind. Still verify every candidate by content. */
export async function collectNovelOutputs(out: string, expected?: Kind): Promise<ProviderOutput[]> {
  const outputs: ProviderOutput[] = []
  async function visit(directory: string, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const name = join(prefix, entry.name)
      if (entry.isDirectory()) {
        await visit(path, name)
        continue
      }
      if (!entry.isFile()) continue
      const suffix = extname(name)
      const kind =
        expected ?? (Object.keys(mediaFiles) as Kind[]).find((k) => mediaFiles[k].test(suffix))
      if (!kind || !mediaFiles[kind].test(suffix)) continue
      const mime = await validateFile(path, kind, constants.MAX_LENGTH).catch(() => undefined)
      if (mime) outputs.push({ type: 'file', kind, mime, name, data: await readFile(path) })
    }
  }
  await visit(out)
  if (!outputs.length)
    throw new ProviderError('unavailable', '即梦短剧已完成，但没有找到可读取的媒体文件。')
  return outputs
}

function resourcesOf(node: DraftNode | undefined, kind: Kind) {
  return (node?.resources ?? []).filter((r) => r.type.toLowerCase() === kind)
}

function unresolved() {
  return new ProviderError(
    'unavailable',
    '无法确认本次生成的素材，请在全能画布中核对并选择版本。',
    { retryable: false },
  )
}

/** A node may include successful resources from earlier generations, in any order. */
export async function downloadCanvasOutputs(
  target: string,
  nodeId: string,
  dir: string,
  signal: AbortSignal,
  before: DraftNode | undefined,
  receipt: unknown,
  kind: Kind,
  count: number,
  replay: boolean,
) {
  const result = mutationSchema.safeParse(receipt)
  if (!result.success && receipt && typeof receipt === 'object' && 'node' in receipt)
    throw unresolved()
  const created = result.success ? result.data.node : undefined
  if (created) {
    if (created.projectId !== undefined && created.projectId.toLowerCase() !== target.toLowerCase())
      throw unresolved()
    if (created.nodeId !== nodeId || created.type !== kind) throw unresolved()
  }
  const [node] = await readNodes(target, [nodeId], undefined, false, signal)
  if (!node || node.type !== kind) throw unresolved()
  const existing = new Set(before?.resources?.map((resource) => resource.resourceId))
  const listed = resourcesOf(node, kind)
  const reported = resourcesOf(created, kind)
  // A sparse read of an existing node does not prove its history was empty.
  if (before && !before.resources && !reported.length) throw unresolved()
  const ids = new Set(
    listed.filter((r) => r.status.toLowerCase() === 'success').map((r) => r.resourceId),
  )
  // Check every resource before testing readiness. A new pending resource
  // alongside an old successful one must never make the old one look current.
  const fresh = (resource: (typeof listed)[number]) => !existing.has(resource.resourceId)
  const candidates = reported.length ? reported : listed
  const selected =
    listed.some(fresh) || reported.some(fresh) ? candidates.filter(fresh) : replay ? reported : []
  if (
    !selected.length ||
    selected.length > count ||
    new Set(selected.map((resource) => resource.resourceId)).size !== selected.length ||
    selected.some((resource) => !ids.has(resource.resourceId))
  )
    throw unresolved()
  const outputs: ProviderOutput[] = []
  for (const resource of selected) {
    const suffix = kind === 'image' ? '.png' : kind === 'video' ? '.mp4' : '.mp3'
    const destination = join(dir, String(outputs.length) + suffix)
    const verified = await jimengCanvasMedia.download(
      target,
      { nodeId, assetId: resource.resourceId, kind, title: resource.name ?? node.title ?? '' },
      destination,
      signal,
    )
    const mime = await validateFile(destination, kind, constants.MAX_LENGTH, verified)
    outputs.push({
      type: 'file',
      kind,
      mime,
      data: await readFile(destination),
      name: (node.title ?? kind) + '-' + (outputs.length + 1) + suffix,
    })
  }
  return { outputs, title: node.title, prompt: node.generation?.prompt }
}
