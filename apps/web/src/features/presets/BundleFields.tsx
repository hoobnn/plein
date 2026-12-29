import { ASPECTS, type BundleKey, type BundleSettings, GENERATION_COUNTS } from '@plein/nodes'
import { useCatalog } from '../../stores/catalog'
import { Select, type SelectOption } from '../../ui/Select'
import { bundleModels, LABELS, usePresets } from './catalog'
import { PresetCover } from './PresetCover'

const groups: Record<string, readonly BundleKey[]> = {
  画面: ['style', 'composition', 'material', 'camera.light', 'palette', 'emotion', 'negative'],
  场景与人物: ['weather', 'timeOfDay', 'era', 'wardrobe', 'action'],
  镜头与摄影机: ['camera.angle', 'camera.move', 'camera.shot', 'body', 'lens', 'focal', 'aperture'],
  声音与剪辑: ['speech', 'music', 'transition', 'pacing'],
}

function Field({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string
  value?: string
  options: SelectOption[]
  disabled: boolean
  onChange(value: string): void
}) {
  const missing = value && !options.some((o) => o.value === value)
  return (
    <div className="flex min-w-0 flex-col gap-tight">
      <span className="text-xs text-ink-muted">{label}</span>
      <Select
        className="w-full"
        aria-label={'组合' + label}
        disabled={disabled}
        value={value ?? ''}
        options={[
          { value: '', label: '保持原值' },
          ...(missing ? [{ value, label: '当前不可用 · ' + value, disabled: true }] : []),
          ...options,
        ]}
        onChange={onChange}
      />
    </div>
  )
}

export function BundleFields({
  value,
  disabled,
  onChange,
}: {
  value: BundleSettings
  disabled: boolean
  onChange(value: BundleSettings): void
}) {
  const presets = usePresets()
  const providers = useCatalog((s) => s.catalog?.providers)
  const picks = value.picks
  const stageFields = (key: 'image' | 'video') => {
    const title = key === 'image' ? '图片' : '视频'
    const stage = value[key] ?? {}
    const update = (patch: NonNullable<BundleSettings['video']>) => {
      const next = Object.fromEntries(
        Object.entries({ ...stage, ...patch }).filter(([, v]) => v !== undefined),
      )
      onChange({ ...value, [key]: Object.keys(next).length ? next : undefined })
    }
    const models = bundleModels(providers, key)
    const selected = models.find((m) => m.value === stage.model)
    const resolutions = selected
      ? (selected.limits?.resolutions ?? [])
      : [...new Set(models.flatMap((m) => m.limits?.resolutions ?? []))]
    const max = Math.min(GENERATION_COUNTS[key], selected?.limits?.count?.max ?? Infinity)
    return (
      <div className="grid grid-cols-2 gap-block sm:grid-cols-3">
        <Field
          label={title + '模型'}
          value={stage.model}
          options={models}
          disabled={disabled}
          onChange={(v) => update({ model: v || undefined, resolution: undefined })}
        />
        <Field
          label={title + '分辨率'}
          value={stage.resolution}
          options={resolutions.map((value) => ({ value }))}
          disabled={disabled}
          onChange={(v) => update({ resolution: v || undefined })}
        />
        <Field
          label={title + '数量'}
          value={String(stage.count ?? '')}
          options={Array.from({ length: max }, (_, i) => ({ value: String(i + 1) }))}
          disabled={disabled}
          onChange={(v) => update({ count: v ? Number(v) : undefined })}
        />
        {key === 'video' && (
          <>
            <Field
              label="视频原声"
              value={String(value.video?.audio ?? '')}
              disabled={disabled}
              options={[
                { value: 'true', label: '开启' },
                { value: 'false', label: '关闭' },
              ]}
              onChange={(v) => update({ audio: v ? v === 'true' : undefined })}
            />
            <Field
              label="视频时长"
              value={String(value.video?.duration ?? '')}
              disabled={disabled}
              options={Array.from({ length: 30 }, (_, i) => ({
                value: String(i + 1),
                label: i + 1 + ' 秒',
              }))}
              onChange={(v) => update({ duration: v ? Number(v) : undefined })}
            />
          </>
        )}
      </div>
    )
  }
  return (
    <div className="flex min-w-0 flex-col gap-block">
      <p className="ui-help">
        只套用选中的项。每次套用读取最新预设，写入作品后独立保存。画布只使用当前节点适用的项，分镜保留原景别。
      </p>
      <Field
        label="画幅"
        value={value.aspectRatio}
        disabled={disabled}
        options={ASPECTS.map((ratio) => ({
          value: ratio,
          label: ratio === 'auto' ? '智能' : ratio,
        }))}
        onChange={(v) => onChange({ ...value, aspectRatio: ASPECTS.find((r) => r === v) })}
      />
      {Object.entries(groups).map(([group, keys]) => (
        <fieldset key={group} className="min-w-0 border-t border-line pt-related">
          <legend className="pr-related font-medium">{group}</legend>
          <div className="grid grid-cols-2 gap-block sm:grid-cols-3">
            {keys.map((key) => (
              <Field
                key={key}
                label={LABELS[key]}
                value={picks[key]}
                disabled={disabled}
                options={presets
                  .filter((p) => p.kind === key)
                  .map((p) => ({
                    value: p.id,
                    label: p.title,
                    icon: p.images?.[0] ? (
                      <PresetCover id={p.images[0]} className="h-5 w-7 rounded-sm" />
                    ) : undefined,
                  }))}
                onChange={(id) => {
                  const next = { ...picks }
                  if (id) next[key] = id
                  else delete next[key]
                  onChange({ ...value, picks: next })
                }}
              />
            ))}
          </div>
        </fieldset>
      ))}
      <fieldset className="flex min-w-0 flex-col gap-block border-t border-line pt-related">
        <legend className="pr-related font-medium">生成参数</legend>
        {stageFields('image')}
        {stageFields('video')}
        <p className="ui-help">
          创作页支持横屏 16:9 和竖屏 9:16，其他画幅只用于画布。视频时长优先于剪辑节奏的每镜时长。
        </p>
      </fieldset>
    </div>
  )
}
