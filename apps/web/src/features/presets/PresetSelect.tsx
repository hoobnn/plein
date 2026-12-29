import {
  type BundleKey,
  type CreativeDesign,
  type CreativePreset,
  type PresetChoice,
  type PresetKind,
  presetChoice,
} from '@plein/nodes'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Select } from '../../ui/Select'
import { LABELS, managePresets, parameterSummary, usePresets } from './catalog'
import { PresetCover } from './PresetCover'

/** 计入内容而不只看 id。改过预设以后，允许继续沿用或重新选中同一条。 */
function sameChoice(p: CreativePreset, old: PresetChoice) {
  return JSON.stringify(presetChoice(p)) === JSON.stringify(presetChoice(old))
}

export function PresetSelect({
  kind,
  label,
  selected,
  placeholder,
  mixed,
  disabled,
  onChange,
  beforeManage,
}: {
  kind: PresetKind
  label?: string
  selected?: PresetChoice
  placeholder?: string
  mixed?: boolean
  disabled?: boolean
  onChange(p?: CreativePreset): void
  beforeManage?(): void
}) {
  const options = usePresets().filter((p) => p.kind === kind)
  const outdated = selected && !options.some((p) => p.id === selected.id && sameChoice(p, selected))
  const current = mixed ? 'mixed' : outdated ? 'previous' : (selected?.id ?? '')
  return (
    <div className="flex min-w-0 items-center gap-tight">
      <Select
        aria-label={label ?? LABELS[kind] + '预设'}
        className="min-w-0 flex-1"
        disabled={disabled}
        value={current}
        options={[
          ...(mixed ? [{ value: 'mixed', label: '多个值', disabled: true }] : []),
          ...(outdated && !mixed
            ? [{ value: 'previous', label: selected.title + ' · 旧版', disabled: true }]
            : []),
          { value: '', label: placeholder ?? '自动' },
          ...options.map((p) => ({
            value: p.id,
            label: [p.title, parameterSummary(p)].filter(Boolean).join(' · '),
            icon: p.images?.[0] ? (
              <PresetCover id={p.images[0]} className="h-5 w-7 rounded-sm" />
            ) : undefined,
          })),
        ]}
        onChange={(id) => onChange(options.find((p) => p.id === id))}
      />
      <Button
        variant="quiet"
        size="sm"
        iconOnly
        title={'管理' + LABELS[kind]}
        aria-label={'管理' + LABELS[kind]}
        onClick={() => {
          beforeManage?.()
          managePresets(kind)
        }}
      >
        <Icon name="presets" size={16} />
      </Button>
    </div>
  )
}

export function DesignFields({
  keys,
  design,
  mixed,
  disabled,
  beforeManage,
  onChange,
}: {
  keys: readonly BundleKey[]
  design: CreativeDesign
  mixed?: ReadonlySet<BundleKey>
  disabled?: boolean
  beforeManage?(): void
  onChange(key: BundleKey, value?: PresetChoice): void
}) {
  return (
    <>
      {keys.map((key) => {
        const current = design[key]
        return (
          <div className="flex min-w-0 flex-col gap-tight" key={key}>
            <span className="text-xs font-medium text-ink-muted">{LABELS[key]}</span>
            <PresetSelect
              kind={key}
              selected={current}
              mixed={mixed?.has(key)}
              disabled={disabled}
              beforeManage={beforeManage}
              onChange={(p) => onChange(key, p && presetChoice(p))}
            />
            {current && !mixed?.has(key) && (
              <p className="ui-help break-words">
                {current.template}
                {current.still && <span className="block">静帧 · {current.still}</span>}
                {current.positive && <span className="block">正向 · {current.positive}</span>}
              </p>
            )}
          </div>
        )
      })}
    </>
  )
}
