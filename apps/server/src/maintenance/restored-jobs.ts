import { randomUUID } from 'node:crypto'
import { lstat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeRun } from '@plein/doc'
import { parseCalls, parseRecovery, recoveryAfter } from '../runs/recovery'
import type { JobStore } from '../runs/store'
import type { DB } from '../storage/db'
import { syncEpochFile } from '../sync/epoch'
import type { Rooms } from '../sync/rooms'
import { atomicText } from './files'

const marker = (dataDir: string) => join(dataDir, 'maintenance', 'restored-jobs')

/** 恢复出的每份工作区都有自己的同步代号，且只在首次打开时隔离未完成任务。 */
export async function markRestoredWorkspace(dataDir: string, epoch: string = randomUUID()) {
  await atomicText(marker(dataDir), epoch)
  await atomicText(syncEpochFile(dataDir), epoch)
}

const NOTE =
  '备份中的任务可能已在快照之后提交或完成，已停止自动续跑。请先核对平台记录，再决定是否重新生成。'

/** 必须先提交任务、批次和画布的变更，再移除标记。中途退出时下次启动仍会检查。 */
export async function holdRestoredJobs(dataDir: string, db: DB, rooms: Rooms, store: JobStore) {
  const file = marker(dataDir)
  const exists = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!exists) return
  db.$client.transaction(() => {
    const at = Date.now()
    const changed = new Set<string>()
    for (const job of store.active()) {
      // 平台调用和远端编号仍可用于人工核查、取回结果。没有提交凭据也不能推断尚未提交。
      const recovery = recoveryAfter('failed', undefined, parseCalls(job.calls))
      store.update(job.id, {
        status: 'failed',
        error: NOTE,
        recovery: JSON.stringify({
          ...parseRecovery(job.recovery),
          state: 'review',
          ...recovery,
          note: NOTE,
        }),
        finished_at: at,
      })
      rooms.withDoc(
        job.canvas_id,
        (doc) => {
          const el = doc.get(job.node_id)
          if (doc.readOnly || el?.kind !== 'node' || el.run?.id !== job.id) return false
          writeRun(doc, job.node_id, { id: job.id, status: 'failed', error: NOTE, at })
          changed.add(job.canvas_id)
          return true
        },
        false,
      )
    }
    for (const id of changed) rooms.get(id).flush()
    for (const group of store.activeGroups()) {
      const summary = { succeeded: 0, cached: 0, failed: 0, canceled: 0, skipped: 0, review: 0 }
      const items = store.batchItems(group.id)
      for (const item of items) {
        const outcome = item.outcome
        if (outcome === 'pending' || outcome === 'running') {
          store.updateBatchItem(group.id, item.node_id, { outcome: 'review', reason: NOTE })
          summary.review++
        } else if (Object.hasOwn(summary, outcome)) summary[outcome as keyof typeof summary]++
      }
      // 老版本的整组运行没有逐项记录。
      if (!items.length) summary.canceled = (JSON.parse(group.targets) as string[]).length
      store.finishGroup(group.id, 'canceled', summary)
    }
  })()
  await rm(file)
}
