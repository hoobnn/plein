import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SYNC_EPOCH_HEADER } from '@plein/protocol'
import type { MiddlewareHandler } from 'hono'
import { z } from 'zod'

export const syncEpochFile = (dataDir: string) => join(dataDir, 'maintenance', 'sync-epoch')

/**
 * 旧页面可能选择留下来核对草稿。即使已关闭 WebSocket，也不能让它通过
 * 改名、删除、重新生成等 HTTP 操作改变恢复后的工作区。
 * 兼容没有浏览器来源、也未声明代号的现有脚本。
 */
export function requireSyncEpoch(epoch: string): MiddlewareHandler {
  return async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()
    const received = c.req.header(SYNC_EPOCH_HEADER)
    if (received === undefined && !c.req.header('origin') && !c.req.header('sec-fetch-site'))
      return next()
    if ((received ?? '') === epoch) return next()
    return c.json(
      {
        error: 'workspace_restored',
        message: '工作区已从备份恢复，本页的操作未执行。请先保留旧稿，再重新打开工作区。',
      },
      409,
    )
  }
}

/** 老工作区没有标记，继续使用原同步通道。损坏或暂时读不到标记时不能退回老通道。 */
export async function readSyncEpoch(dataDir: string): Promise<string> {
  const value = await readFile(syncEpochFile(dataDir), 'utf8').catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    },
  )
  if (value === null) return ''
  const epoch = z.string().uuid().safeParse(value.trim())
  if (!epoch.success) throw new Error('工作区同步标记损坏，请核对恢复记录后再启动')
  return epoch.data
}
