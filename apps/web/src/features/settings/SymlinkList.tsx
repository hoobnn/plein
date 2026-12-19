import { type MaintenanceStatus, SYMLINK_BATCH_SIZE } from '@plein/protocol'
import { useRef } from 'react'
import { Button } from '../../ui/Button'
import { confirmDialog } from '../../ui/Dialog'
import { bytes } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { maintenanceApi } from './maintenance-client'

export function SymlinkList({
  paths,
  originals,
  locked,
  perform,
  onCleaned,
}: {
  paths: string[]
  originals?: MaintenanceStatus['linkedOriginals']
  locked: boolean
  perform(fn: () => Promise<string | void>, options?: { refreshOnError?: boolean }): Promise<void>
  onCleaned(): void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const selectedOriginal = useRef<string | null>(null)
  if (!paths.length) return null
  const replace = (file?: File) => {
    const path = selectedOriginal.current
    const record = path && originals?.[path]
    if (!file || !record || locked) return
    void perform(
      async () => {
        if (file.size !== record.size)
          throw new Error(
            `请选择「${record.name}」的原件（${bytes(record.size)}），所选文件大小不符。`,
          )
        await maintenanceApi.replaceLinkedOriginal(record.id, file)
        onCleaned()
        return `已用核对过的原件替换「${record.name}」的链接，现有素材引用已保留`
      },
      { refreshOnError: true },
    )
  }
  const remove = (selected: string[]) =>
    void perform(
      async () => {
        const preview = await maintenanceApi.previewSymlinks(selected)
        const protectedLinks = preview.protected.map(({ path, reason }) => `${path}（${reason}）`)
        if (!preview.paths.length) return `已保留链接。\n${protectedLinks.join('\n')}`
        const ok = await confirmDialog({
          title: `清理 ${preview.paths.length} 个符号链接？`,
          message: [
            '只移除链接，目标文件和目录会保留。此操作无法撤销。',
            preview.unusedAssets ? `同时移除 ${preview.unusedAssets} 个无引用素材的登记记录。` : '',
            ...preview.paths,
            protectedLinks.length ? '以下链接会保留' : '',
            ...protectedLinks,
          ]
            .filter(Boolean)
            .join('\n'),
          danger: true,
          confirmLabel: '确认清理链接',
        })
        if (!ok) return
        const result = await maintenanceApi.cleanupSymlinks(preview.token)
        onCleaned()
        return `已清理 ${result.deleted} 个符号链接，目标文件和目录已保留`
      },
      { refreshOnError: true },
    )

  const row = (path: string) => {
    const record = originals && Object.hasOwn(originals, path) ? originals[path] : undefined
    return (
      <li key={path} className="flex min-w-0 flex-wrap items-center gap-related">
        <div className="min-w-0 flex-1 basis-48 select-text">
          {record && (
            <p className="break-all">
              {record.name} · {bytes(record.size)}
            </p>
          )}
          <code className="text-xs break-all text-ink-muted">{path}</code>
        </div>
        <div className="flex items-center gap-tight">
          {record && (
            <Button
              size="sm"
              variant="secondary"
              disabled={locked}
              aria-label={`为「${record.name}」选择原件`}
              onClick={() => {
                selectedOriginal.current = path
                picker.current?.click()
              }}
            >
              选择原件…
            </Button>
          )}
          <Button
            size="sm"
            variant="danger"
            disabled={locked}
            onClick={() => remove([path])}
            aria-label={`清理链接 ${path}`}
          >
            清理链接
          </Button>
        </div>
      </li>
    )
  }

  return (
    <div
      role="alert"
      className="ui-note flex min-w-0 flex-col gap-related rounded-lg bg-surface-2 p-3"
    >
      <div className="flex items-start gap-related">
        <span className="text-warning">
          <Icon name="warning" />
        </span>
        <p>以下 {paths.length} 个条目是符号链接。常规统计、素材清理和备份会跳过这些链接。</p>
      </div>
      <input
        type="file"
        ref={picker}
        hidden
        onChange={(e) => {
          replace(e.currentTarget.files?.[0])
          e.currentTarget.value = ''
        }}
      />
      <ul className="space-y-2">{paths.slice(0, 5).map(row)}</ul>
      {paths.length > 5 && (
        <details>
          <summary className="cursor-pointer text-ink-muted">其余 {paths.length - 5} 个</summary>
          <ul className="mt-2 space-y-2">{paths.slice(5).map(row)}</ul>
        </details>
      )}
      <div className="flex flex-wrap items-center justify-between gap-related">
        <p className="ui-help">
          清理只移除链接。
          {originals && Object.keys(originals).length
            ? '选择原件后，Plein 会核对文件内容并用副本替换链接。下次备份会包含这份素材。'
            : '如需纳入备份，请把原文件复制回该位置替换链接。'}
        </p>
        {paths.length > 1 && (
          <Button
            size="sm"
            variant="danger"
            disabled={locked}
            onClick={() => remove(paths.slice(0, SYMLINK_BATCH_SIZE))}
          >
            {paths.length > SYMLINK_BATCH_SIZE
              ? `清理前 ${SYMLINK_BATCH_SIZE} 个链接`
              : '清理全部链接'}
          </Button>
        )}
      </div>
    </div>
  )
}
