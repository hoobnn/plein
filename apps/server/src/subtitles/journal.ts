import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { SubmissionAudit } from '@plein/protocol'
import { parseModelRef } from '@plein/plugin-sdk'

import {
  addCredentialUsage,
  type CallRecord,
  type CredentialUsage,
} from '../plugins/provider-protocol'

export interface StoredRecognition {
  assetId: string
  model: string
  record?: CallRecord | null
  migratedFrom?: string
  history?: Array<{ record: CallRecord; at: number; action: string }>
  audit?: SubmissionAudit[]
  confirmedReset?: boolean
  dismissed?: true
}

export function readRecord(file: string): StoredRecognition | undefined {
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as StoredRecognition & CallRecord
    return 'record' in stored ? stored : { assetId: '', model: '', record: stored }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

/** 设置页低频查询：扫描识别记录，只统计当前还没完成结果入库的调用。 */
export function subtitleCredentialUsage(root: string): CredentialUsage {
  const usage: CredentialUsage = {}
  let files: string[]
  try {
    files = readdirSync(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return usage
    throw error
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    try {
      const stored = readRecord(join(root, file))
      const record = stored?.record
      if (!stored || stored.dismissed || !record || record.state === 'done') continue
      const provider = record.provider ?? parseModelRef(stored.model)?.provider
      if (provider) addCredentialUsage(usage, provider, record)
    } catch {
      // 单个损坏或写入中断的识别文件不影响设置页读取其他用量。
    }
  }
  return usage
}

// 粗粒度文件系统可能给连续两次原子替换相同的目录时间，进程内写入还要核对代次。
let writes = 0

/** 识别日志均由原子替换发布。目录不变时复用上次汇总，不反复解析历史字幕。 */
export function subtitleUsageReader(root: string) {
  let last: { stamp: bigint; writes: number; usage: CredentialUsage } | undefined
  return (): CredentialUsage => {
    const stamp = statSync(root, { bigint: true, throwIfNoEntry: false })?.mtimeNs
    if (stamp === undefined) {
      last = undefined
      return {}
    }
    if (last?.stamp !== stamp || last.writes !== writes)
      last = { stamp, writes, usage: subtitleCredentialUsage(root) }
    return last.usage
  }
}

/** 同一文件保存当前调用、关联信息和审计；完整写入并fsync后原子替换。 */
export function writeRecord(file: string, value: StoredRecognition) {
  const tmp = `${file}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(value))
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, file)
    writes++
  } finally {
    if (fd !== undefined) closeSync(fd)
    rmSync(tmp, { force: true })
  }
}
