import { z } from 'zod'

export const MaintenanceSettings = z.object({
  autoBackup: z.boolean().default(true),
  intervalHours: z
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .default(24),
  keepBackups: z.number().int().min(1).max(100).default(7),
  /** 最近上传的素材留足使用窗口；引用中的素材始终保留。 */
  unusedDays: z.number().int().min(1).max(3650).default(30),
  trashDays: z.number().int().min(1).max(365).default(30),
})
export type MaintenanceSettings = z.infer<typeof MaintenanceSettings>

export interface LocalBackup {
  id: string
  createdAt: number
  bytes: number
  files: number
  path: string
  /** 未纳入备份的符号链接路径（相对数据目录）。 */
  skippedSymlinks: string[]
  /** 原文件被符号链接替换而未纳入备份的素材 id。 */
  missingAssets: string[]
}

export interface MaintenanceStatus {
  settings: MaintenanceSettings
  running: 'backup' | 'cleanup' | 'restore' | 'settings' | null
  nextBackupAt: number | null
  lastAttemptAt: number | null
  lastBackupAt: number | null
  lastError: string | null
  backups: LocalBackup[]
  /** 清单不可用的目录另行保留，不参与正常备份轮换。 */
  unreadableBackups?: string[]
  /** 已登记、下次启动时换进数据目录的恢复；没有则为 null */
  pendingRestore: PendingRestoreInfo | null
  trash: Array<{
    id: string
    createdAt: number
    assets: number
    bytes: number
    expiresAt: number
    recoveryError?: string
  }>
  /** 数据目录里被跳过的符号链接路径（相对数据目录）。 */
  skippedSymlinks: string[]
  /** 可用同一份本地文件修复的已登记原件。无需读取链接目标。 */
  linkedOriginals?: Record<string, { id: string; name: string; size: number }>
  /** 因权限不足而跳过、未纳入统计的目录（相对数据目录）。 */
  unreadableDirs: string[]
}

export interface DataSpace {
  total: number
  database: number
  originals: number
  derivatives: number
  temporary: number
  backups: number
  trash: number
  restored: number
  other: number
  assets: number
  referencedAssets: number
  unusedAssets: number
  reclaimableBytes: number
}

export interface CleanupPreview {
  token: string
  expiresAt: number
  assets: number
  bytes: number
  unusedDays: number
  /** 跨所有者、所有画布与历史候选、任务、资产库、模板和命名检查点共同保护。 */
  protectedAssets: number
}

export const MaintenanceToken = z.object({ token: z.string().uuid() })

/** 清理仅接受用户确认过的具体编号，不以「全部」匹配请求发出后新增的备份。 */
export const DeleteBackups = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) })
export const SYMLINK_BATCH_SIZE = 1000
export const InspectSymlinks = z.object({
  paths: z.array(z.string().min(1).max(4096)).min(1).max(SYMLINK_BATCH_SIZE),
})

export interface SymlinkCleanupPreview {
  token: string
  paths: string[]
  protected: Array<{ path: string; reason: string }>
  /** 失去原件的无引用素材同时取消登记，否则后续备份会因缺失原件而中止。 */
  unusedAssets: number
}

export interface BackupDeletion {
  deleted: number
  bytes: number
}

export interface CleanupResult {
  id: string | null
  assets: number
  bytes: number
  expiresAt: number
}
export interface PendingRestoreInfo {
  backupId: string
  /** 被恢复的那份备份的生成时间 */
  backupCreatedAt: number
  requestedAt: number
  /** 恢复前自动生成的当前数据备份 */
  preRestoreBackupId: string
}

/** 应用内恢复的登记结果：数据下次启动时才会被替换 */
export interface RestoreScheduled extends PendingRestoreInfo {
  restartRequired: true
  missingAssets: string[]
}

export interface BackupRestored {
  path: string
  /** 在一个新目录生成完整副本；切换前先关闭 Plein。 */
  restartRequired: true
  /** 备份时原文件是符号链接而未纳入副本的素材 id。 */
  missingAssets: string[]
}
