import { shotPresets } from '@plein/nodes'
import { type ReactNode, useState } from 'react'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { type Stage, useStudio } from './store'

interface Option {
  label: string
  value: string
}
const presets = (slot: string): Option[] =>
  shotPresets
    .filter((item) => item.slot === slot)
    .map((item) => ({ label: item.title, value: item.template }))
const words = (list: string[]): Option[] => list.map((label) => ({ label, value: label }))

const FIELDS = [
  { key: 'cameraMotion', label: '运镜', options: presets('camera.move'), hint: '镜头运动方式' },
  {
    key: 'cameraAngle',
    label: '角度',
    options: presets('camera.angle'),
    hint: '机位高度与视角',
  },
  { key: 'lighting', label: '光影', options: presets('camera.light'), hint: '光线方向与氛围' },
  {
    key: 'emotion',
    label: '情绪',
    options: words([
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
    ]),
    hint: '同时影响配音语气',
  },
] as const
type Key = (typeof FIELDS)[number]['key']
export type Directions = Partial<Record<Key, string>>

/**
 * 镜头语言：运镜、角度、光影、情绪。拆镜头时模型会先填好，它们会一起写进生成要求；
 * 收起时也把已有的值写出来，免得用户不知道画面为什么是这样。
 */
export function Directing({
  stage,
  value,
  mixed = false,
  readOnly,
  children,
  onChange,
}: {
  /** 画面是静止的，不谈运镜 */
  stage: Stage
  value: Directions
  /** 几镜一起改：空着表示各不相同 */
  mixed?: boolean
  readOnly: boolean
  children?: ReactNode
  onChange(patch: Directions): void
}) {
  const open = useStudio((s) => s.directing)
  const fields = FIELDS.filter((field) => stage === 'video' || field.key !== 'cameraMotion')
  const summary = fields
    .map((field) => value[field.key]?.trim())
    .filter(Boolean)
    .join(' · ')
  return (
    <section>
      <button
        type="button"
        className="studio-directing"
        aria-expanded={open}
        onClick={() => useStudio.setState({ directing: !open })}
      >
        <span className="studio-label mb-0">镜头语言</span>
        {!open && (
          <span className="min-w-0 flex-1 truncate text-right text-xs text-ink-muted">
            {summary || fields.map((field) => field.label).join('、')}
          </span>
        )}
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
      </button>
      {open && (
        <div className="flex flex-col gap-3 pt-2">
          {fields.map((field) => (
            <Choice
              key={field.key}
              label={field.label}
              options={field.options}
              hint={mixed && value[field.key] === undefined ? '多个值' : field.hint}
              value={value[field.key] ?? ''}
              readOnly={readOnly}
              onChange={(text) => onChange({ [field.key]: text })}
            />
          ))}
          {children}
        </div>
      )}
    </section>
  )
}

/** 能自己写，也能从常用说法里挑 */
function Choice({
  label,
  hint,
  value,
  options,
  readOnly,
  onChange,
}: {
  label: string
  hint: string
  value: string
  options: readonly Option[]
  readOnly: boolean
  onChange(value: string): void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return (
    <div className="flex items-center gap-2">
      <span className="w-8 flex-none text-xs text-ink-muted">{label}</span>
      <input
        className="ui-input min-w-0 flex-1"
        aria-label={label}
        readOnly={readOnly}
        placeholder={hint}
        value={draft ?? value}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft !== null && draft.trim() !== value) onChange(draft.trim())
          setDraft(null)
        }}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
        }}
      />
      {!readOnly && (
        <Button
          variant="quiet"
          size="sm"
          iconOnly
          aria-label={`选择${label}`}
          aria-expanded={!!anchor}
          onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
        >
          <Icon name="chevronDown" />
        </Button>
      )}
      <AnimatePresence>
        {anchor && (
          <Popover
            anchor={anchor}
            placement="below"
            label={`常用${label}`}
            width={options.some((option) => option.label !== option.value) ? 340 : 200}
            onClose={() => setAnchor(null)}
          >
            <div className="ui-scrollbar max-h-80 overflow-y-auto">
              {options.map((option) => (
                <Button
                  key={option.label}
                  variant="menu"
                  aria-pressed={option.value === value}
                  onClick={() => {
                    onChange(option.value)
                    setAnchor(null)
                  }}
                >
                  <span className="flex-none">{option.label}</span>
                  {option.label !== option.value && (
                    <span className="min-w-0 flex-1 truncate text-right text-xs text-ink-subtle">
                      {option.value}
                    </span>
                  )}
                </Button>
              ))}
              {value && (
                <>
                  <div className="ui-sep" />
                  <Button
                    variant="menu"
                    onClick={() => {
                      onChange('')
                      setAnchor(null)
                    }}
                  >
                    清除
                  </Button>
                </>
              )}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </div>
  )
}
