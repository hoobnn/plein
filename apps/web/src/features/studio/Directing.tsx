import {
  CAMERA_PARTS,
  cameraLabel,
  type CameraPart,
  composeCamera,
  PALETTES,
  parseCamera,
  type Shot,
  SHOT_SIZES,
  shotPresets,
} from '@plein/nodes'
import { type ReactNode, useState } from 'react'
import { Button } from '../../ui/Button'
import { Icon, type IconName } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { CameraPreview, PalettePreview, presetOf, PresetPreview, SizePreview } from './Previews'
import type { Stage } from './store'

type Key =
  | 'shotSize'
  | 'cameraAngle'
  | 'cameraMotion'
  | 'camera'
  | 'lighting'
  | 'palette'
  | 'emotion'
export type Directions = Partial<Pick<Shot, Key>>

interface Option {
  label: string
  value: string
  preview?: ReactNode
}

const presets = (slot: string): Option[] =>
  shotPresets
    .filter((item) => item.slot === slot)
    .map((item) => ({
      label: item.title,
      value: item.template,
      preview: <PresetPreview id={item.id} />,
    }))

const EMOTIONS = [
  '平静',
  '温暖',
  '开心',
  '紧张',
  '悲伤',
  '愤怒',
  '害怕',
  '神秘',
  '惊讶',
  '失落',
  '坚定',
  '浪漫',
  '压抑',
  '幽默',
]

const FIELDS: ReadonlyArray<{
  key: Key
  label: string
  icon: IconName
  hint: string
  options: readonly Option[]
}> = [
  {
    key: 'shotSize',
    label: '景别',
    icon: 'frame',
    hint: '',
    options: SHOT_SIZES.map((size) => ({
      label: size,
      value: size,
      preview: <SizePreview size={size} />,
    })),
  },
  {
    key: 'cameraAngle',
    label: '角度',
    icon: 'video',
    hint: '机位高度与视角',
    options: presets('camera.angle'),
  },
  {
    key: 'cameraMotion',
    label: '运镜',
    icon: 'video',
    hint: '例如：先固定两秒，再缓慢推近到手部',
    options: presets('camera.move'),
  },
  { key: 'camera', label: '摄影机', icon: 'video', hint: '其他要求，例如：轻微暗角', options: [] },
  {
    key: 'lighting',
    label: '光影',
    icon: 'sun',
    hint: '光线方向与氛围',
    options: presets('camera.light'),
  },
  {
    key: 'palette',
    label: '配色',
    icon: 'palette',
    hint: '例如：灰绿与砖红，低饱和',
    options: PALETTES.map((item) => ({
      label: item.label,
      value: item.value,
      preview: <PalettePreview colors={item.colors} />,
    })),
  },
  {
    key: 'emotion',
    label: '情绪',
    icon: 'expression',
    hint: '同时影响配音语气',
    options: EMOTIONS.map((label) => ({ label, value: label })),
  },
]

/** 镜头列表里的一行拍法：景别和运镜 */
export function shotLine(shot: Pick<Shot, 'shotSize' | 'cameraMotion' | 'cuts'>) {
  if ((shot.cuts?.length ?? 0) > 1) return `${shot.cuts!.length} 个分段`
  const move = shot.cameraMotion?.trim()
  return [shot.shotSize, move && (presetOf(move)?.title ?? move)].filter(Boolean).join(' · ')
}

/**
 * 镜头语言：每一项都直接列出来，带示意图，点开挑或自己写。
 * 没选的写「自动」，由模型决定；拆镜头时模型填过的照样显示，用户知道画面为什么是这样。
 */
export function Directing({
  stage,
  value,
  mixed = false,
  segmented = false,
  readOnly,
  total = 0,
  onChange,
  onApplyAll,
}: {
  /** 画面是静止的，不谈运镜 */
  stage: Stage
  value: Directions
  /** 几镜一起改：空着表示各不相同 */
  mixed?: boolean
  /** 已拆成分段：景别和运镜在各分段里设 */
  segmented?: boolean
  readOnly: boolean
  /** 全片镜头数，用在「应用到全部」上 */
  total?: number
  onChange(patch: Directions): void
  /** 把这一项用到全片 */
  onApplyAll?(patch: Directions): void
}) {
  const [open, setOpen] = useState<{ key: Key; anchor: HTMLElement } | null>(null)
  const fields = FIELDS.filter((field) =>
    segmented
      ? field.key !== 'cameraMotion' && field.key !== 'shotSize'
      : stage === 'video' || field.key !== 'cameraMotion',
  )
  const field = open && FIELDS.find((item) => item.key === open.key)
  const change = (key: Key, text: string) => onChange({ [key]: text } as Directions)
  return (
    <section aria-label="镜头语言">
      <h3 className="studio-label">镜头语言</h3>
      <div className="studio-directions">
        {fields.map((item) => {
          const text = value[item.key]?.trim() ?? ''
          const picked = item.options.find(
            (option) => !!text && (option.value === text || option.label === text),
          )
          const shown = item.key === 'camera' ? cameraLabel(text) : (picked?.label ?? text)
          return (
            <button
              key={item.key}
              type="button"
              className="studio-direction"
              aria-label={`${item.label}：${shown || (mixed && value[item.key] === undefined ? '多个值' : '自动')}`}
              aria-expanded={open?.key === item.key}
              data-set={!!text || undefined}
              disabled={readOnly}
              title={text || undefined}
              onClick={(event) =>
                setOpen(
                  open?.key === item.key ? null : { key: item.key, anchor: event.currentTarget },
                )
              }
            >
              <span className="studio-direction-art">
                {item.key === 'camera' && text ? (
                  <CameraPreview value={text} />
                ) : (
                  (picked?.preview ?? <Icon name={item.icon} size={16} />)
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-ink-subtle">{item.label}</span>
                <span className="block truncate">
                  {shown || (mixed && value[item.key] === undefined ? '多个值' : '自动')}
                </span>
              </span>
            </button>
          )
        })}
      </div>
      <AnimatePresence>
        {open && field && (
          <Popover
            key={field.key}
            anchor={open.anchor}
            placement="below"
            label={field.label}
            width={field.key === 'camera' ? 440 : field.key === 'emotion' ? 320 : 380}
            initialFocus={false}
            onClose={() => setOpen(null)}
          >
            {field.key === 'camera' ? (
              <CameraPicker
                value={value.camera ?? ''}
                hint={field.hint}
                onChange={(text) => change('camera', text)}
              />
            ) : (
              <>
                {field.key !== 'shotSize' && (
                  <OwnWords
                    label={`自定义${field.label}`}
                    hint={field.hint}
                    value={value[field.key] ?? ''}
                    onChange={(text) => change(field.key, text)}
                  />
                )}
                <div className="studio-options" data-plain={field.key === 'emotion' || undefined}>
                  {field.options.map((option) => (
                    <button
                      key={option.label}
                      type="button"
                      className="studio-option"
                      aria-pressed={
                        option.value === value[field.key] || option.label === value[field.key]
                      }
                      title={option.value}
                      onClick={() => {
                        change(field.key, option.value)
                        setOpen(null)
                      }}
                    >
                      {option.preview && (
                        <span className="studio-option-art">{option.preview}</span>
                      )}
                      <span>{option.label}</span>
                    </button>
                  ))}
                </div>{' '}
              </>
            )}
            <footer className="studio-options-foot">
              {field.key !== 'shotSize' && (
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={!value[field.key]}
                  onClick={() => {
                    change(field.key, '')
                    setOpen(null)
                  }}
                >
                  恢复自动
                </Button>
              )}
              <span className="flex-1" />
              {onApplyAll && total > 1 && (
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={() => {
                    onApplyAll({ [field.key]: value[field.key] ?? '' } as Directions)
                    setOpen(null)
                  }}
                >
                  应用到全部 {total} 个镜头
                </Button>
              )}
            </footer>
          </Popover>
        )}
      </AnimatePresence>
    </section>
  )
}

/** 机身、镜头、焦距、光圈各选一项，上面的示意图跟着变 */
function CameraPicker({
  value,
  hint,
  onChange,
}: {
  value: string
  hint: string
  onChange(value: string): void
}) {
  const { picks, rest } = parseCamera(value)
  const pick = (part: CameraPart, id: string | undefined) =>
    onChange(composeCamera({ ...picks, [part]: id }, rest))
  return (
    <>
      <div className="studio-camera-stage">
        <CameraPreview value={value} />
      </div>
      <div className="studio-camera-parts">
        {CAMERA_PARTS.map((part) => (
          <div key={part.key} role="radiogroup" aria-label={part.label}>
            <span className="studio-label">{part.label}</span>
            {[{ id: undefined, label: '自动', value: undefined }, ...part.options].map((option) => (
              <button
                key={option.label}
                type="button"
                role="radio"
                aria-checked={picks[part.key] === option.id}
                title={option.value}
                onClick={() => pick(part.key, option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
        ))}
      </div>
      <OwnWords
        label="自定义摄影机"
        hint={hint}
        value={rest}
        onChange={(text) => onChange(composeCamera(picks, text))}
      />
    </>
  )
}

function OwnWords({
  label,
  hint,
  value,
  onChange,
}: {
  label: string
  hint: string
  value: string
  onChange(value: string): void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      className="ui-input w-full flex-none"
      aria-label={label}
      placeholder={hint}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== null && draft.trim() !== value) onChange(draft.trim())
        setDraft(null)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') return
        event.stopPropagation()
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
      }}
    />
  )
}
