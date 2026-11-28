import { createHash } from 'node:crypto'
import { stableStringify } from '@plein/canonical'

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 按稳定 JSON 编码计算小写十六进制摘要。已持久化的任务和平台调用以此识别同一份内容。 */
export function canonicalHash(value: unknown): string {
  return sha256(stableStringify(value))
}
