import { zipSync } from 'fflate'
import { sha256 } from '../hash'

export interface SourceFile {
  path: string
  sha256: string
  bytes: number
}

export function describeSourceFiles(entries: Record<string, Uint8Array>): SourceFile[] {
  return Object.entries(entries)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, data]) => ({ path, sha256: sha256(data), bytes: data.byteLength }))
}

/** 归档按文件加入顺序排列，最后加入清单；固定压缩级别、时间和 JSON 换行。 */
export function zipSourceProject(
  entries: Record<string, Uint8Array>,
  manifest: object,
): Uint8Array {
  // ZIP 用本地时间编码。保留已有可写时区的字节，西半球的旧值会落在 1979 年。
  const epoch = new Date('1980-01-01T00:00:00Z')
  const mtime = epoch.getFullYear() < 1980 ? new Date(1980, 0, 1) : epoch
  const files = {
    ...entries,
    'manifest.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2) + '\n'),
  }
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, data]) => [path, [data, { level: 0, mtime }]]),
    ),
  )
}
