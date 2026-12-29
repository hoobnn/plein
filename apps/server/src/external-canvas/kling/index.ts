import { open } from 'node:fs/promises'
import type { RemoteMedia } from '@plein/protocol'
import type { CanvasProvider, RemoteGroup, RemoteItem } from '../provider'
import type { ExternalMediaProvider } from '../media-provider'
import { KlingError, openGraph, type KlingBrowser } from './browser'
import { publishFile, saveNote } from './editor'
import { decodeGraph, klingResource, writeNote } from './graph'

async function downloadFile(url: string, destination: string, maxSize: number) {
  if (!klingResource(url)) throw new KlingError('可灵媒体来源无效。')
  const signal = AbortSignal.timeout(180_000)
  const file = await open(destination, 'wx', 0o600)
  try {
    const response = await fetch(url, { redirect: 'error', signal })
    if (!response.ok || !response.body) throw new KlingError('可灵下载地址已失效，请刷新素材列表。')
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > maxSize) throw new KlingError('可灵素材超过本机上传限制。')
      await file.writeFile(chunk)
    }
  } catch (e) {
    if (e instanceof KlingError) throw e
    throw new KlingError('可灵素材下载失败，请刷新素材列表后重试。')
  } finally {
    await file.close()
  }
}

export function klingChannel(browser: KlingBrowser, maxSize: number) {
  const groups = new WeakMap<RemoteItem[], RemoteGroup[]>()
  // Scope a download URL to the actual server-side selection. The client only receives stable IDs.
  const resources = new WeakMap<RemoteMedia, { target: string; url: string }>()
  const read = (target: string) =>
    browser.withPage(async (page) => decodeGraph(await openGraph(page, target)))
  const canvas: CanvasProvider = {
    projects: () => browser.projects(),
    async list(target) {
      const result = await read(target)
      groups.set(result.items, result.groups)
      return result.items
    },
    async importGroups(_target, items) {
      return groups.get(items) ?? []
    },
    createKinds: ['text'],
    validateCreate(fields) {
      writeNote(fields)
    },
    create(target, fields) {
      return browser.withPage(async (page) => saveNote(page, await openGraph(page, target), fields))
    },
    async update(target, item, fields) {
      if (!item.editable || item.kind !== 'text')
        throw new KlingError('可灵只支持写回可编辑的便签。')
      writeNote(fields)
      await browser.withPage(async (page) =>
        saveNote(page, await openGraph(page, target), fields, item),
      )
    },
  }
  const media: ExternalMediaProvider = {
    uploadLimit: 128 * 1024 * 1024,
    async listMedia(target) {
      const graph = await read(target)
      return graph.files.map(({ media, url }) => {
        resources.set(media, { target, url })
        return media
      })
    },
    async download(target, selection, destination) {
      const file = resources.get(selection)
      if (!file || file.target !== target) throw new KlingError('可灵素材选择已变化，请重新读取。')
      await downloadFile(file.url, destination, maxSize)
    },
    async publish(target, source, operation, completed, signal) {
      signal?.throwIfAborted()
      const { nodeId, assetId } = await browser.withPage(async (page) =>
        publishFile(page, await openGraph(page, target), source, operation, completed, signal),
      )
      return { nodeId, assetId }
    },
  }
  return { canvas, media, auth: browser.auth.bind(browser) }
}
