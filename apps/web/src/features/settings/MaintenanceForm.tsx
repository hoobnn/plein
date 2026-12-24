import type { MaintenanceSettings, MaintenanceStatus } from '@plein/protocol'
import { useId, useState } from 'react'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'
import { Switch } from '../../ui/Switch'
import { stampTime } from '../../ui/format'

const scheduleFields = [
  ['intervalHours', '备份间隔（小时）', 720],
  ['keepBackups', '保留最近几份', 100],
] as const
const cleanupFields = [
  ['unusedDays', '未引用素材保留（天）', 3650],
  ['trashDays', '回收站保留（天）', 365],
] as const
type Field = (typeof scheduleFields)[number] | (typeof cleanupFields)[number]
type NumberKey = Field[0]

export function MaintenanceForm({
  status: { settings, nextBackupAt },
  locked,
  onEdit,
  onSave,
}: {
  status: MaintenanceStatus
  locked: boolean
  onEdit(): void
  onSave(next: MaintenanceSettings, reset: () => void): void
}) {
  const formId = useId()
  const [autoDraft, setAutoDraft] = useState<boolean | null>(null)
  const [drafts, setDrafts] = useState<Partial<Record<NumberKey, string>>>({})
  const [invalid, setInvalid] = useState<Partial<Record<NumberKey, boolean>>>({})
  const enabled = autoDraft ?? settings.autoBackup
  // 关掉自动备份后隐藏的字段不提交，也不算改动
  const dirty =
    enabled !== settings.autoBackup ||
    [...(enabled ? scheduleFields : []), ...cleanupFields].some(
      ([key]) => drafts[key] !== undefined && drafts[key] !== String(settings[key]),
    )

  function renderField([key, title, maximum]: Field) {
    const id = `${formId}-${key}`
    const hint = `请输入 1–${maximum} 之间的整数`
    return (
      <div key={key} className="ui-field">
        <label htmlFor={id} className="ui-label">
          {title}
        </label>
        <Input
          id={id}
          className="w-full tabular-nums"
          type="number"
          required
          step={1}
          min={1}
          max={maximum}
          value={drafts[key] ?? settings[key]}
          disabled={locked}
          aria-invalid={invalid[key] || undefined}
          aria-describedby={invalid[key] ? `${id}-error` : undefined}
          onChange={(event) => {
            event.currentTarget.setCustomValidity('')
            const value = event.currentTarget.value
            setDrafts((previous) => ({ ...previous, [key]: value }))
            setInvalid((previous) => ({ ...previous, [key]: false }))
            onEdit()
          }}
          onInvalid={(event) => {
            event.preventDefault()
            event.currentTarget.setCustomValidity(hint)
            setInvalid((previous) => ({ ...previous, [key]: true }))
            const input = event.currentTarget
            const first = input.form?.querySelector<HTMLInputElement>('[aria-invalid="true"]')
            ;(first ?? input).focus()
          }}
        />
        {invalid[key] && (
          <span id={`${id}-error`} className="ui-help text-danger">
            {hint}
          </span>
        )}
      </div>
    )
  }

  return (
    <form
      className="flex flex-col gap-group"
      aria-label="维护设置"
      onSubmit={(event) => {
        event.preventDefault()
        if (locked) return
        const next = { ...settings, autoBackup: enabled }
        // 隐藏字段不参与校验/提交。此时必须沿用服务端的保留份数，避免意外轮换。
        for (const [key] of enabled ? [...scheduleFields, ...cleanupFields] : cleanupFields)
          if (drafts[key] !== undefined) next[key] = Number(drafts[key])
        onSave(next, () => {
          setAutoDraft(null)
          setDrafts({})
          setInvalid({})
        })
      }}
    >
      <div className="grid gap-x-section gap-y-group compact:grid-cols-2">
        <section className="flex flex-col gap-block" aria-label="自动备份">
          <div className="flex h-5 items-center justify-between gap-block">
            <h3 className="text-sm font-semibold text-ink">自动备份</h3>
            <Switch
              label="启用自动备份"
              checked={enabled}
              disabled={locked}
              onChange={(checked) => {
                setAutoDraft(checked)
                onEdit()
              }}
            />
          </div>
          {enabled && (
            <>
              <div className="grid gap-block sm:grid-cols-2">{scheduleFields.map(renderField)}</div>
              <div className="ui-help space-y-1">
                <p>保存后立即清理超出份数的旧备份，待恢复的备份和恢复前快照会保留。</p>
                {nextBackupAt != null && <p>下次备份 {stampTime(nextBackupAt)}</p>}
              </div>
            </>
          )}
        </section>
        <section className="flex flex-col gap-block" aria-label="素材清理规则">
          <h3 className="flex h-5 items-center text-sm font-semibold text-ink">素材清理规则</h3>
          <div className="grid gap-block sm:grid-cols-2">{cleanupFields.map(renderField)}</div>
          <p className="ui-help">
            超过保留期且没有引用的素材，在下方「存储空间」检查后移入回收站。
          </p>
        </section>
      </div>
      <div className="flex items-center gap-related">
        <Button type="submit" variant="primary" disabled={locked || !dirty}>
          保存设置
        </Button>
        {dirty && <span className="ui-help">有未保存的更改</span>}
      </div>
    </form>
  )
}
