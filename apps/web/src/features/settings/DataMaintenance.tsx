import type { BackupRestored, CleanupPreview } from '@plein/protocol'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Button } from '../../ui/Button'
import { bytes, stampTime } from '../../ui/format'
import { BackupList } from './BackupList'
import { SymlinkList } from './SymlinkList'
import { MaintenanceForm } from './MaintenanceForm'
import { queryClient } from '../../api/query'
import { desktop } from '../../desktop'
import { maintenanceApi } from './maintenance-client'

const statusKey = ['maintenance', 'status'] as const

/** 设置中的数据维护；接口仅在本机模式开放。 */
export function DataMaintenance() {
  const status = useQuery({
    queryKey: statusKey,
    queryFn: maintenanceApi.status,
    refetchInterval: (query) => (query.state.error ? false : 10_000),
  })
  const space = useQuery({
    queryKey: ['maintenance', 'space'],
    queryFn: maintenanceApi.space,
    retry: false,
  })
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<CleanupPreview | null>(null)
  const [restored, setRestored] = useState<BackupRestored | null>(null)
  const feedback = useRef<HTMLDivElement>(null)
  const cleanupPreview = useRef<HTMLDivElement>(null)
  const inspectButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (message || error) feedback.current?.scrollIntoView({ block: 'nearest' })
  }, [message, error])
  useEffect(() => {
    if (preview) {
      cleanupPreview.current?.scrollIntoView({ block: 'nearest' })
      cleanupPreview.current?.focus({ preventScroll: true })
    }
  }, [preview])
  const perform = async (
    fn: () => Promise<string | void>,
    options?: { dropsPreview?: boolean; refreshOnError?: boolean },
  ) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError(null)
    setMessage(null)
    setRestored(null)
    try {
      setMessage((await fn()) ?? null)
      await Promise.all([status.refetch(), space.refetch()])
    } catch (e) {
      setError((e as Error).message)
      // 只有清理这一步失败才作废预检结果：预检的令牌是一次性的，
      // 别的操作失败不该把用户已经看过的「可清理素材」预览一起清掉。
      if (options?.dropsPreview) setPreview(null)
      if (options?.refreshOnError) await Promise.all([status.refetch(), space.refetch()])
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const retryStatus = (
    <Button
      variant="secondary"
      className="self-start"
      disabled={busy || status.isFetching}
      onClick={() => void status.refetch()}
    >
      重试读取维护状态
    </Button>
  )
  if (!status.data)
    return (
      <div className="flex flex-col gap-3">
        <p
          role={status.error ? 'alert' : 'status'}
          className={status.error ? 'text-sm text-danger' : 'text-sm text-ink-subtle'}
        >
          {status.error ? `读取维护状态失败：${status.error.message}` : '读取数据维护状态…'}
        </p>
        {status.error && retryStatus}
      </div>
    )
  const locked = busy || status.data.running != null
  return (
    <div className="flex min-w-0 flex-col gap-section">
      {(locked || message || error || status.error) && (
        <div ref={feedback} className="flex flex-col gap-3">
          {locked && (
            <p role="status" className="text-xs text-ink-subtle">
              维护处理中…
            </p>
          )}
          {message && (
            <p role="status" className="text-xs break-all whitespace-pre-line text-ink-muted">
              {message}
            </p>
          )}
          {restored && (
            <div className="ui-note rounded-lg bg-surface-2 p-3">
              <p>
                已恢复到：<code className="break-all">{restored.path}</code>
              </p>
              {restored.missingAssets.length > 0 && (
                <p className="mt-2">
                  备份时有 {restored.missingAssets.length}{' '}
                  个素材因符号链接未纳入副本，恢复结果里同样缺失。
                </p>
              )}
              <p className="mt-2 text-ink-muted">
                当前数据仍在使用。
                {desktop
                  ? '完全退出 Plein 后，将副本中的文件复制到原数据目录。'
                  : '先关闭 Plein，再以此目录作为 PLEIN_DATA_DIR 启动服务。'}
                不要在运行时覆盖数据库。
              </p>
            </div>
          )}
          {error && (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          )}
          {status.error && (
            <div className="flex flex-col gap-3">
              <p role="alert" className="text-sm text-danger">
                维护状态更新失败：{status.error.message}
              </p>
              {retryStatus}
            </div>
          )}
        </div>
      )}
      {status.data.lastError && (
        <p role="alert" className="text-xs break-all text-danger">
          最近维护失败：{status.data.lastError}
        </p>
      )}
      {!!status.data.unreadableBackups?.length && (
        <p role="alert" className="ui-note break-all text-ink-muted">
          以下备份的清单无法读取，原目录已保留。其他备份仍可使用。
          {status.data.unreadableBackups.join('、')}
        </p>
      )}
      {!!status.data.unreadableDirs?.length && (
        <p role="alert" className="ui-note break-all text-ink-muted">
          无法读取这些目录，已跳过统计。{status.data.unreadableDirs.join('、')}
        </p>
      )}
      <SymlinkList
        paths={status.data.skippedSymlinks}
        originals={status.data.linkedOriginals}
        locked={locked}
        perform={perform}
        onCleaned={() => setPreview(null)}
      />
      <MaintenanceForm
        status={status.data}
        locked={locked}
        onEdit={() => {
          setMessage(null)
          setError(null)
        }}
        onSave={(next, reset) =>
          void perform(async () => {
            const saved = await maintenanceApi.settings(next)
            queryClient.setQueryData(statusKey, saved)
            reset()
            setPreview(null)
            return '维护设置已保存'
          })
        }
      />
      <BackupList status={status.data} locked={locked} perform={perform} onRestore={setRestored} />
      <section className="flex flex-col gap-3" aria-label="存储空间">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-ink">存储空间</h3>
          <Button
            variant="quiet"
            className="-mr-3 hover:bg-hover"
            disabled={locked}
            onClick={() => void Promise.all([status.refetch(), space.refetch()])}
          >
            刷新
          </Button>
        </div>
        {space.error && (
          <p role="status" className="text-xs text-ink-subtle">
            空间统计暂不可用：{space.error.message}
          </p>
        )}
        {space.data && (
          <>
            <p className="text-sm">
              共 {bytes(space.data.total)} · {space.data.assets} 个素材
            </p>
            <dl className="grid gap-x-5 gap-y-2 text-xs tabular-nums sm:grid-cols-2">
              {(
                [
                  ['原始素材', space.data.originals],
                  ['缩略图及衍生物', space.data.derivatives],
                  ['数据库', space.data.database],
                  ['临时文件', space.data.temporary],
                  ['备份', space.data.backups],
                  ['回收站', space.data.trash],
                  ['恢复的副本', space.data.restored],
                  ['其他', space.data.other],
                ] as const
              ).map(([label, size]) => (
                <div key={label} className="flex justify-between gap-2">
                  <dt className="text-ink-subtle">{label}</dt>
                  <dd>{bytes(size)}</dd>
                </div>
              ))}
            </dl>
            <p className="ui-note text-ink-muted">
              可回收 {space.data.unusedAssets} 个素材（{bytes(space.data.reclaimableBytes)}
              ）。画布、历史候选、任务、资产库、模板和检查点的引用都会保留。临时文件不参与清理。
            </p>
          </>
        )}
        <Button
          ref={inspectButton}
          variant="secondary"
          className="self-start"
          disabled={locked}
          onClick={() =>
            void perform(async () => {
              setPreview(await maintenanceApi.preview())
            })
          }
        >
          检查可清理素材
        </Button>
        {preview && (
          <div
            ref={cleanupPreview}
            role="region"
            aria-label="清理预览"
            tabIndex={-1}
            className="ui-note flex flex-col gap-3 rounded-lg bg-surface-2 p-3"
          >
            {preview.assets === 0 ? (
              <p role="status">
                暂无可清理素材。被引用或未超过 {preview.unusedDays} 天保留期的素材不会清理。
              </p>
            ) : (
              <>
                <p>
                  将 {preview.assets} 个登记和修改时间都超过 {preview.unusedDays}{' '}
                  天、且未引用的素材（
                  {bytes(preview.bytes)}
                  ）移入回收站。保留 {preview.protectedAssets} 个被引用的素材。
                </p>
                <p className="text-ink-subtle">
                  回收站到期后才释放磁盘空间，到期前可以恢复。确认前数据有变化会要求重新检查。
                </p>
              </>
            )}
            <div className="flex gap-2">
              {preview.assets > 0 && (
                <Button
                  variant="secondary"
                  disabled={locked}
                  onClick={() =>
                    void perform(
                      async () => {
                        const result = await maintenanceApi.cleanup(preview.token)
                        setPreview(null)
                        return `已将 ${result.assets} 个素材移入回收站`
                      },
                      // 清理的令牌用过即废：失败后必须重新预检，不能拿旧结果再试。
                      { dropsPreview: true, refreshOnError: true },
                    )
                  }
                >
                  确认移入回收站
                </Button>
              )}
              <Button
                variant="quiet"
                disabled={locked}
                onClick={() => {
                  setPreview(null)
                  inspectButton.current?.focus()
                }}
              >
                取消
              </Button>
            </div>
          </div>
        )}
      </section>
      {status.data.trash.length > 0 && (
        <section className="flex flex-col gap-3" aria-label="回收站">
          <h3 className="text-sm font-semibold text-ink">回收站</h3>
          {status.data.trash.map((trash) => (
            <div
              key={trash.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-line p-3 text-xs"
            >
              <span>
                {trash.assets} 个素材 · {bytes(trash.bytes)}
                {trash.recoveryError ? (
                  <span role="alert" className="mt-1 block break-all text-danger">
                    恢复未完成，已暂停清除。请修复后重试。{trash.recoveryError}
                  </span>
                ) : (
                  <span className="mt-1 block text-ink-subtle">
                    到期：{stampTime(trash.expiresAt)}
                  </span>
                )}
              </span>
              <Button
                variant="secondary"
                disabled={locked}
                onClick={() =>
                  void perform(
                    async () => {
                      const result = await maintenanceApi.restoreTrash(trash.id)
                      return `已恢复 ${result.assets} 个素材`
                    },
                    { refreshOnError: true },
                  )
                }
              >
                恢复素材
              </Button>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}
