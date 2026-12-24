import { Toggle } from '@base-ui/react/toggle'
import { ToggleGroup } from '@base-ui/react/toggle-group'
import type { ReactNode } from 'react'
import { cn } from './cn'
import { Icon, type IconName } from './icons'
import { SlidePill } from './Slide'

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  icon?: IconName
  glyph?: ReactNode
  extra?: ReactNode
  disabled?: boolean
}

// 默认画质等选项的值可以是空字符串，Base UI 会把空值视为未指定。
const optionKey = (value: string) => 'option:' + value

/** 共享单选分段。方向键移动焦点，空格或回车切换，重复按选中项保留当前选择。 */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  iconOnly = false,
  size = 'md',
  disabled = false,
  layout = 'inline',
}: {
  label: string
  options: ReadonlyArray<SegmentedOption<NoInfer<T>>>
  value: T
  onChange(value: NoInfer<T>): void
  iconOnly?: boolean
  size?: 'md' | 'lg'
  disabled?: boolean
  layout?: 'inline' | 'block' | 'aspect'
}) {
  return (
    <ToggleGroup
      aria-label={label}
      disabled={disabled}
      value={[optionKey(value)]}
      onValueChange={([key]) => {
        const next = options.find((o) => optionKey(o.value) === key)
        if (next && !next.disabled && next.value !== value) onChange(next.value)
      }}
      data-slot="toggle-group"
      data-size={size}
      className={cn(
        'ui-seg ui-slide',
        layout !== 'inline' && 'ui-seg-block',
        layout === 'aspect' && 'ui-seg-aspect',
      )}
    >
      <SlidePill variant="seg" />
      {options.map((o) => (
        <Toggle
          key={o.value}
          value={optionKey(o.value)}
          disabled={disabled || o.disabled}
          aria-label={iconOnly ? o.label : undefined}
          // 文字已经显示时不再弹出同样的提示
          title={iconOnly ? o.label : undefined}
          data-slot="toggle-group-item"
          className={cn('ui-seg-item', iconOnly && 'ui-icon-btn')}
        >
          {o.icon && <Icon name={o.icon} size={14} />}
          {o.glyph}
          {!iconOnly && <span className="truncate tabular-nums">{o.label}</span>}
          {o.extra !== undefined && <span className="text-ink-subtle tabular-nums">{o.extra}</span>}
        </Toggle>
      ))}
    </ToggleGroup>
  )
}
