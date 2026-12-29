import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { parseNovelTarget } from './targets'
import type { ExternalMediaProvider, RemoteMedia } from './media-provider'
import {
  command,
  invoke,
  save,
  listCards,
  nodeId,
  projectsInSpace,
  toItem,
  readNovelCard,
  readNovelPage,
  novelPageSize,
  resolveNovelTarget,
  type NovelCard,
} from './jimeng-novel'

const mediaKind = z.enum(['image', 'video', 'audio'])
const currentMedia = z.object({
  nodeId,
  config: z.object({ type: mediaKind }),
  state: z.object({ selectedAssetId: nodeId, status: z.string().nullish() }),
})

async function uploadToSpace(
  target: string,
  team: string | undefined,
  source: string,
  kind: RemoteMedia['kind'],
  signal?: AbortSignal,
) {
  if (team === undefined) throw new Error('无法确认项目所属即梦空间，未上传素材')
  const { projectId } = parseNovelTarget(target)
  if (!(await projectsInSpace(team, signal)).some((p) => p.id === projectId))
    throw new Error('目标短剧不在当前确认的空间内，未上传素材')
  const asset = z
    .object({ assetId: nodeId, type: mediaKind, status: z.literal('ready') })
    .parse(
      await command(
        undefined,
        ['resource', 'upload', '--file', source, '--wait', '30'],
        team,
        signal,
      ),
    )
  if (asset.type !== kind) throw new Error('上传后的素材类型与原文件不同')
  return asset
}

// Only caller-owned files resolved by the Plein asset store can reach this server-side API.
async function replaceMedia(target: string, media: RemoteMedia, source: string): Promise<string> {
  if (!isAbsolute(source)) throw new Error('需要服务端素材文件的绝对路径')
  const id = nodeId.parse(media.nodeId)
  const args = ['node', 'get', '--node-id', id]
  const anchor = await invoke(target, args)
  const assertCurrent = (raw: unknown) => {
    const n = currentMedia.parse(raw)
    if (n.state.status === 'running') throw new Error('即梦短剧节点正在生成，请等待结束后重新选择')
    if (
      n.nodeId !== id ||
      n.config.type !== media.kind ||
      n.state.selectedAssetId !== media.assetId
    )
      throw new Error('即梦短剧当前素材已变化，请刷新后核对')
  }
  assertCurrent(anchor.data)
  const team = anchor.confirmedTeam
  const asset = await uploadToSpace(target, team, source, media.kind)
  const scoped = team + '/' + parseNovelTarget(target).projectId
  assertCurrent(await command(scoped, args))
  const result = currentMedia.parse(
    await save(scoped, ['node', 'update', '--node-id', id], { assetId: asset.assetId }),
  )
  if (
    result.nodeId !== id ||
    result.config.type !== media.kind ||
    result.state.selectedAssetId !== asset.assetId
  )
    throw new Error('短剧素材绑定回执未确认，请重新读取当前节点')
  return asset.assetId
}

async function selectedMedia(
  target: string,
  cards: NovelCard[],
  team?: string,
  checkReplace = true,
): Promise<RemoteMedia[]> {
  const projectId = parseNovelTarget(target).projectId
  const writableSpace =
    checkReplace &&
    !!team &&
    cards.some((n) => n.selectedAssetId && mediaKind.safeParse(n.type).success) &&
    (await projectsInSpace(team).then(
      (projects) => projects.some((p) => p.id === projectId),
      () => false,
    ))
  return cards.flatMap((n) => {
    if (!n.selectedAssetId) return []
    const kind = mediaKind.safeParse(n.type === 'role' || n.type === 'scene' ? 'image' : n.type)
    if (!kind.success) return []
    return [
      {
        nodeId: n.nodeId,
        assetId: nodeId.parse(n.selectedAssetId),
        kind: kind.data,
        ...(n.type === 'audio' ? { audioNode: true as const } : {}),
        title: toItem(n).fields.title,
        replaceable: writableSpace && n.status !== 'running' && mediaKind.safeParse(n.type).success,
      },
    ]
  })
}

// A first-page hint saves CLI launches for small projects and dense batches.
// Only remember node IDs for a bounded number of qualified projects, never
// selected assets or cursors. Both checks always re-read the live selection.
const firstPageIds = new Map<string, Set<string>>()
function rememberFirstPage(target: string, cards: NovelCard[]) {
  if (parseNovelTarget(target).teamId === undefined) return
  firstPageIds.delete(target)
  firstPageIds.set(target, new Set(cards.slice(0, novelPageSize).map((card) => card.nodeId)))
  if (firstPageIds.size > 16) firstPageIds.delete(firstPageIds.keys().next().value!)
}

export const jimengNovelMedia: ExternalMediaProvider = {
  uploadLimit: 128 * 1024 * 1024,
  resolveTarget: resolveNovelTarget,
  async upload(target, source, _operation, signal) {
    const asset = await uploadToSpace(
      target,
      parseNovelTarget(target).teamId,
      source.path,
      source.kind,
      signal,
    )
    return asset.assetId
  },
  async listMedia(target) {
    const { cards, team } = await listCards(target)
    rememberFirstPage(target, cards)
    return selectedMedia(target, cards, team)
  },
  async readMedia(target, id) {
    const { card, team } = await readNovelCard(target, id)
    return selectedMedia(target, [card], team)
  },
  async readImportMedia(target, ids, onFailure) {
    const unique = [...new Set(ids)]
    const cards = new Map<string, NovelCard>()
    const teams = new Set<string | undefined>()
    const hint = firstPageIds.get(target)
    if (hint && unique.filter((id) => hint.has(id)).length >= 2) {
      const first = await readNovelPage(target)
      teams.add(first.team)
      rememberFirstPage(target, first.items)
      for (const card of first.items) cards.set(card.nodeId, card)
    }
    // A moved item may have fallen off the first page. Never scan the rest
    // of the project or reuse an old cursor to find it.
    const missing = unique.filter((id) => !cards.has(id))
    for (let start = 0; start < missing.length; start += 4) {
      const group = missing.slice(start, start + 4)
      const settled = await Promise.allSettled(group.map((id) => readNovelCard(target, id)))
      for (const [index, result] of settled.entries()) {
        if (result.status === 'rejected') {
          if (!onFailure) throw result.reason
          onFailure(group[index]!, result.reason)
          continue
        }
        teams.add(result.value.team)
        if (teams.size > 1) throw new Error('读取短剧节点期间空间发生变化，请重新读取')
        cards.set(result.value.card.nodeId, result.value.card)
      }
    }
    return selectedMedia(
      target,
      unique.flatMap((id) => cards.get(id) ?? []),
      undefined,
      false,
    )
  },
  async download(target, media, destination) {
    if (!isAbsolute(destination)) throw new Error('需要服务端临时文件的绝对路径')
    const id = nodeId.parse(media.nodeId)
    const data = z
      .object({ nodeId, assetId: nodeId, localPath: z.string() })
      .parse(await command(target, ['node', 'download', '--node-id', id, '--out', destination]))
    if (
      data.nodeId !== id ||
      data.assetId !== media.assetId ||
      resolve(data.localPath) !== resolve(destination)
    )
      throw new Error('即梦短剧下载回执与所选素材不符，请刷新后重试')
  },
  replace: replaceMedia,
}
