import { type PresetContent, TRANSITIONS, type TransitionName } from '@plein/nodes'
import { Input } from '../../ui/Input'
import { Select } from '../../ui/Select'
import { BundleFields } from './BundleFields'

const EMOTIONS = {
  calm: '平静',
  happy: '高兴',
  sad: '悲伤',
  angry: '愤怒',
  fearful: '害怕',
  disgusted: '厌恶',
  surprised: '惊讶',
} as const

/** 原生数字输入允许在编辑过程中暂时留空，避免 0.8 之类的小数被截断。 */
function NumberField({
  label,
  value,
  min,
  max,
  step = 0.01,
  disabled,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  disabled: boolean
  onChange(value: number): void
}) {
  return (
    <label className="flex min-w-0 flex-col gap-tight">
      <span className="font-medium">{label}</span>
      <Input
        type="number"
        required
        aria-label={label}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        defaultValue={value}
        onChange={(e) => onChange(e.currentTarget.valueAsNumber)}
      />
      <span className="ui-help">
        {min}–{max}
      </span>
    </label>
  )
}

export function ParameterFields({
  draft,
  disabled,
  update,
}: {
  draft: PresetContent
  disabled: boolean
  update(patch: Partial<PresetContent>): void
}) {
  const { kind, transition, pacing, speech, bundle } = draft
  if (bundle)
    return (
      <BundleFields value={bundle} disabled={disabled} onChange={(bundle) => update({ bundle })} />
    )
  if (kind === 'negative' || kind === 'action') {
    const negative = kind === 'negative'
    const key = negative ? 'positive' : 'still'
    const label = negative ? '正向写法' : '静帧姿态'
    return (
      <label className="flex flex-col gap-tight">
        <span className="font-medium">{label}（选填）</span>
        <textarea
          className="ui-input ui-scrollbar min-h-20 w-full resize-y py-related text-base"
          rows={3}
          maxLength={500}
          aria-label={label}
          value={draft[key] ?? ''}
          disabled={disabled}
          placeholder={
            negative
              ? '例如 手指轮廓分明，指节自然弯曲'
              : '例如 双脚前后错开，上身微倾，双肘弯曲蓄势'
          }
          onChange={(e) => update({ [key]: e.target.value || undefined })}
        />
        <span className="ui-help">
          {negative
            ? '没有独立负面提示词字段的模型会使用这句话。留空时这些模型会跳过本项。'
            : '图片生成使用这个起始姿态。留空时沿用动作描述。'}
        </span>
      </label>
    )
  }
  if (transition)
    return (
      <div className="grid grid-cols-2 gap-block">
        <div className="flex flex-col gap-tight">
          <span className="font-medium">转场方式</span>
          <Select
            aria-label="转场方式"
            disabled={disabled}
            value={transition.transition}
            options={TRANSITIONS.map((value) => ({
              value,
              label: value === '无' ? '硬切（无转场）' : value,
            }))}
            onChange={(value) =>
              update({ transition: { ...transition, transition: value as TransitionName } })
            }
          />
        </div>
        {transition.transition !== '无' && (
          <NumberField
            label="转场时长（秒）"
            min={0.2}
            max={2}
            value={transition.transitionDuration}
            disabled={disabled}
            onChange={(transitionDuration) =>
              update({ transition: { ...transition, transitionDuration } })
            }
          />
        )}
      </div>
    )
  if (pacing)
    return (
      <div className="grid grid-cols-1 gap-block sm:grid-cols-3">
        <NumberField
          label="每镜时长（秒）"
          min={1}
          max={30}
          step={1}
          disabled={disabled}
          value={pacing.shotSeconds}
          onChange={(shotSeconds) => update({ pacing: { ...pacing, shotSeconds } })}
        />
        <NumberField
          label="剪辑倍速"
          min={0.25}
          max={4}
          disabled={disabled}
          value={pacing.speed}
          onChange={(speed) => update({ pacing: { ...pacing, speed } })}
        />
        <NumberField
          label="对白间隔（秒）"
          min={0}
          max={10}
          disabled={disabled}
          value={pacing.lineGap}
          onChange={(lineGap) => update({ pacing: { ...pacing, lineGap } })}
        />
      </div>
    )
  if (speech)
    return (
      <div className="grid grid-cols-2 gap-block">
        <NumberField
          label="语速（倍）"
          min={0.5}
          max={2}
          disabled={disabled}
          value={speech.speed}
          onChange={(speed) => update({ speech: { ...speech, speed } })}
        />
        <div className="flex min-w-0 flex-col gap-tight">
          <span className="font-medium">备用情绪</span>
          <Select
            aria-label="备用情绪"
            disabled={disabled}
            value={speech.emotion ?? ''}
            options={[
              { value: '', label: '沿用模型设置' },
              ...Object.entries(EMOTIONS).map(([value, label]) => ({ value, label })),
            ]}
            onChange={(v) =>
              update({ speech: { ...speech, emotion: (v || undefined) as typeof speech.emotion } })
            }
          />
          <span className="ui-help">仅在 MiniMax 不支持自由语气时使用，手填情绪优先。</span>
        </div>
      </div>
    )
  return null
}
