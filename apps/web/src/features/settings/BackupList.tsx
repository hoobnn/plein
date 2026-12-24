import { CheckboxGroup } from '@base-ui/react/checkbox-group'
import type { BackupRestored, LocalBackup, MaintenanceStatus } from '@plein/protocol'
import { useState } from 'react'
import { Button } from '../../ui/Button'
import { Checkbox } from '../../ui/Checkbox'
import { confirmDialog } from '../../ui/Dialog'
import { bytes, stampTime } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { maintenanceApi } from './maintenance-client'

export function BackupList({
  status: { backups, pendingRestore: pending, lastBackupAt },
  locked,
  perform,
  onRestore,
}: {
  status: MaintenanceStatus
  locked: boolean
  perform(fn: () => Promise<string>, options?: { refreshOnError?: boolean }): Promise<void>
  onRestore(copy: BackupRestored): void
}) {
  const [selection, setSelection] = useState<string[] | null>(null)
  const protection = (id: string) =>
    id === pending?.backupId ? '待恢复' : id === pending?.preRestoreBackupId ? '恢复前快照' : null
  const available = backups.filter((b) => !protection(b.id))
  const selected = available.filter((b) => selection?.includes(b.id))
  const deleting = selection !== null && available.length > 0
  const remove = async (items: LocalBackup[]) => {
    if (!items.length || locked) return
    const size = bytes(items.reduce((sum, b) => sum + b.bytes, 0))
    const title = items.length === 1 ? '删除这份备份？' : `删除选中的 ${items.length} 份备份？`
    if (
      !(await confirmDialog({
        title,
        message: `${items.length === 1 ? stampTime(items[0]!.createdAt) : '共 ' + items.length + ' 份'} · ${size}\n删除后无法恢复，当前项目和素材不受影响。`,
        confirmLabel: '确认删除',
        danger: true,
      }))
    )
      return
    await perform(
      async () => {
        const result = await maintenanceApi.deleteBackups(items.map((b) => b.id))
        setSelection(null)
        return `已删除 ${result.deleted} 份备份（${bytes(result.bytes)}）`
      },
      { refreshOnError: true },
    )
  }

  return (
    <section aria-label="本机备份" className="flex min-w-0 flex-col gap-block">
      <div className="flex flex-wrap items-center justify-between gap-related">
        <h3 className="text-sm font-semibold text-ink">
          本机备份
          {backups.length > 0 && (
            <span className="ml-2 font-normal text-ink-subtle">{backups.length} 份</span>
          )}
        </h3>
        <div className="flex flex-wrap gap-related">
          {available.length > 1 || deleting ? (
            <Button
              variant="quiet"
              disabled={locked}
              onClick={() => setSelection(deleting ? null : [])}
            >
              {deleting ? '取消选择' : '清理备份'}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            disabled={locked}
            onClick={() =>
              void perform(async () => {
                const backup = await maintenanceApi.backup()
                return `备份完成：${bytes(backup.bytes)}`
              })
            }
          >
            <Icon name="history" />
            立即备份
          </Button>
        </div>
      </div>
      <div className="ui-help space-y-1">
        <p>备份包含项目、素材、历史、平台密钥和本机插件。</p>
        {!backups.length ? (
          <p>尚无备份，可以先点「立即备份」。</p>
        ) : (
          lastBackupAt != null && <p>最近成功 {stampTime(lastBackupAt)}</p>
        )}
      </div>
      {pending && (
        <div
          role="status"
          className="ui-note flex flex-col gap-related rounded-lg bg-surface-2 p-3"
        >
          <p>
            已安排恢复到 {stampTime(pending.backupCreatedAt)} 的备份。完全退出并重新打开 Plein
            后生效。恢复前已备份当前数据，原数据也会保留在 maintenance/replaced 里。
          </p>
          <Button
            variant="secondary"
            className="self-start"
            disabled={locked}
            onClick={() =>
              void perform(async () => {
                await maintenanceApi.cancelRestore()
                return '已取消恢复'
              })
            }
          >
            取消恢复
          </Button>
        </div>
      )}
      {backups.length > 0 && (
        <CheckboxGroup
          aria-label="备份列表"
          allValues={available.map((b) => b.id)}
          value={selected.map((b) => b.id)}
          onValueChange={setSelection}
          disabled={locked}
          className="min-w-0 divide-y divide-line rounded-lg border border-line"
        >
          {deleting && (
            <div className="flex flex-wrap items-center justify-between gap-related px-3 py-2">
              <label className="inline-flex items-center gap-related text-sm">
                <Checkbox parent aria-label="全选可删除的备份" />
                全选可删除的备份
              </label>
              <Button
                size="sm"
                variant="danger"
                disabled={locked || !selected.length}
                onClick={() => void remove(selected)}
              >
                删除所选（{selected.length}）
              </Button>
            </div>
          )}
          {backups.map((backup) => {
            const protectedAs = protection(backup.id)
            const time = stampTime(backup.createdAt)
            return (
              <div key={backup.id} className="flex flex-wrap items-center gap-related p-3">
                {deleting && !protectedAs && (
                  <Checkbox value={backup.id} aria-label={`选择 ${time} 的备份`} />
                )}
                <div className="flex min-w-0 flex-1 basis-48 flex-col gap-tight text-xs">
                  <div className="flex flex-wrap items-center gap-related tabular-nums">
                    <span className="text-sm font-medium">{time}</span>
                    <span className="text-ink-muted">{bytes(backup.bytes)}</span>
                    {protectedAs && (
                      <span className="inline-flex items-center gap-tight text-ink-muted">
                        <Icon name="lock" size={12} />
                        {protectedAs}
                      </span>
                    )}
                  </div>
                  <span className="truncate text-ink-subtle select-text" title={backup.path}>
                    {backup.path}
                  </span>
                  {!!backup.missingAssets?.length && (
                    <span className="text-warning">
                      未包含 {backup.missingAssets.length} 个链接素材
                    </span>
                  )}
                </div>
                {!deleting && (
                  <div className="flex flex-wrap items-center gap-tight">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={locked || !!pending}
                      onClick={async () => {
                        const ok = await confirmDialog({
                          title: '从这份备份恢复？',
                          message: `将用 ${time} 的备份替换当前全部数据（项目、素材、平台密钥）。恢复前会先自动备份当前数据。完全退出并重新打开 Plein 后生效。`,
                          confirmLabel: '安排恢复',
                          danger: true,
                        })
                        if (!ok) return
                        void perform(async () => {
                          const result = await maintenanceApi.scheduleRestore(backup.id)
                          return `已安排恢复${result.missingAssets.length ? `（有 ${result.missingAssets.length} 个素材因符号链接未纳入备份）` : ''}，请完全退出并重新打开 Plein`
                        })
                      }}
                    >
                      从此备份恢复
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={locked}
                      onClick={() =>
                        void perform(async () => {
                          onRestore(await maintenanceApi.restoreCopy(backup.id))
                          return '完整性校验通过，已恢复到新目录'
                        })
                      }
                    >
                      恢复副本
                    </Button>
                    <Button
                      size="sm"
                      iconOnly
                      variant="danger"
                      disabled={locked || !!protectedAs}
                      aria-label={`删除备份 ${time}`}
                      title={protectedAs ? `${protectedAs}暂时不能删除` : '删除备份'}
                      onClick={() => void remove([backup])}
                    >
                      <Icon name="trash" size={14} />
                    </Button>
                  </div>
                )}
              </div>
            )
          })}
        </CheckboxGroup>
      )}
    </section>
  )
}
