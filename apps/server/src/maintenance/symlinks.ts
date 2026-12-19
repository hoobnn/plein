import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIRECTORY_MARKER } from '@plein/protocol/local-server'
import { safeRelative } from './files'

/** 只看链接本身。父级也用 lstat，不能让中间一级把 unlink 引到其他目录。 */
export function linkIdentity(root: string, path: string): string | null {
  if (!safeRelative(path) || path.includes('\0') || /^maintenance(?:\/|$)/i.test(path)) return null
  const parts = path.split('/')
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    if (!lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) return null
  }
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false, bigint: true })
  if (!stat?.isSymbolicLink()) return null
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
}

/** 目录链接没有可安全枚举的子项。保护正在使用的库、恢复中的任务及登记过的素材目录。 */
export function inspectLink(path: string, assets: Set<string>, refs: Set<string>) {
  if (path === DATA_DIRECTORY_MARKER || /^plein\.db(?:-|$)/i.test(path))
    return { reason: '数据目录正在使用' }
  if (/^(?:job-outputs|subtitle-recognition)(?:\/|$)/i.test(path))
    return { reason: '任务恢复需要保留此路径' }
  if (/^assets(?:\/[a-f0-9]{2})?$/i.test(path) && assets.size) {
    const shard = path.split('/')[1]?.toLowerCase()
    if (!shard || [...assets].some((id) => id.startsWith(shard)))
      return { reason: '这个目录可能包含已登记的素材' }
  }
  const match = /^assets\/([a-f0-9]{2})\/([a-f0-9]{64})$/i.exec(path)
  if (match) {
    const id = match[2]!.toLowerCase()
    if (path !== `assets/${id.slice(0, 2)}/${id}`) return { reason: '素材路径与登记格式不一致' }
    if (refs.has(id)) return { reason: '素材仍被引用，请先替换原文件或移除引用' }
    if (assets.has(id)) return { assetId: id }
  }
  return {}
}
