import { composingKey } from '@plein/canvas-core/keyboard'
import { Select as Base } from '@base-ui/react/select'
import { type KeyboardEvent, type ReactNode, useRef } from 'react'
import { flushSync } from 'react-dom'
import { cn } from './cn'
import { Icon } from './icons'
import { claimMenuEscape } from './menuEscape'

export interface SelectOption {
  value: string
  label?: string
  disabled?: boolean
  icon?: ReactNode
}

/**
 * 下拉选择（Base UI Select + Nova 样式）：替代原生下拉，弹层与应用里其他菜单一致。
 * 菜单已显示时同步完成触发器到选项的键盘导航；输入首字跳转、选择和 Esc 由 Base UI 处理。
 * 关闭后焦点回到按钮。
 */
export function Select({
  id,
  value,
  options,
  onChange,
  disabled = false,
  restoreFocusOnSelect = true,
  className = '',
  'aria-label': ariaLabel,
}: {
  id?: string
  value: string
  options: readonly SelectOption[]
  onChange(value: string): void
  disabled?: boolean
  /** 选中后入口会退出时，由调用方安置焦点；取消仍返回原入口。 */
  restoreFocusOnSelect?: boolean
  className?: string
  'aria-label'?: string
}) {
  const items = options.map((o) => ({
    value: o.value,
    label: o.label ?? o.value,
    disabled: o.disabled,
    icon: o.icon,
  }))
  const popup = useRef<HTMLDivElement>(null)
  const changed = useRef(false)
  const size = className.includes('ui-input-xs')
    ? 'xs'
    : className.includes('ui-input-lg')
      ? 'lg'
      : 'md'
  // Base UI 允许聚焦禁用项。应用内快速连续选择时跳过它们，避免回车落空。
  // 弹层刚打开、焦点还在触发器上时也按相同规则定位。
  function navigate(e: KeyboardEvent<HTMLElement>) {
    const menu = popup.current
    if (
      !menu ||
      menu.hasAttribute('data-closed') ||
      composingKey(e.nativeEvent) ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)
    )
      return
    const entries = [...menu.querySelectorAll<HTMLElement>('[role="option"]')]
    const current = entries.findIndex((item) => item === document.activeElement)
    if (current !== -1 && !entries.some((item) => item.hasAttribute('data-disabled'))) return
    const index =
      current !== -1
        ? current
        : entries.findIndex((item) => item.getAttribute('aria-selected') === 'true')
    const backwards = e.key === 'ArrowUp' || e.key === 'End'
    const step = backwards ? -1 : 1
    const edge = backwards ? entries.length - 1 : 0
    let next = index === -1 || e.key === 'Home' || e.key === 'End' ? edge : index + step
    while (entries[next]?.hasAttribute('data-disabled')) next += step
    const item = entries[next]
    e.preventDefault()
    e.stopPropagation()
    if (item) {
      flushSync(() => item.focus({ preventScroll: true }))
      item.scrollIntoView({ block: 'nearest' })
    }
  }
  const selected = items.find((o) => o.value === value)
  return (
    <Base.Root
      disabled={disabled || !items.length}
      value={value}
      items={items}
      modal={false}
      onOpenChange={(open, details) => {
        if (open) changed.current = false
        else if (details.reason === 'escape-key') claimMenuEscape(details.event)
      }}
      onValueChange={(v) => {
        if (v !== null && v !== value) {
          changed.current = true
          if (restoreFocusOnSelect) onChange(v)
          else flushSync(() => onChange(v))
        }
      }}
    >
      <Base.Trigger
        id={id}
        data-slot="select-trigger"
        data-size={size}
        onKeyDownCapture={navigate}
        aria-label={ariaLabel}
        title={selected?.label ?? value}
        className={cn('ui-select', className)}
      >
        <Base.Value data-slot="select-value" className="ui-choice-label">
          {selected?.icon}
          <span className="truncate">{selected?.label ?? value}</span>
        </Base.Value>
        <Base.Icon className="ui-disclosure-chevron pointer-events-none flex text-ink-muted">
          <Icon name="chevronDown" />
        </Base.Icon>
      </Base.Trigger>
      <Base.Portal>
        <Base.Positioner
          alignItemWithTrigger={false}
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="isolate z-70"
        >
          <Base.Popup
            data-slot="select-content"
            finalFocus={restoreFocusOnSelect ? undefined : () => !changed.current}
            className="ui-menu ui-choice-popup ui-select-popup ui-scrollbar"
            ref={popup}
            onKeyDownCapture={navigate}
          >
            <Base.ScrollUpArrow className="top-0 z-10 flex w-full cursor-default items-center justify-center bg-menu py-1">
              <Icon name="chevronUp" />
            </Base.ScrollUpArrow>
            <Base.List aria-label={ariaLabel}>
              {items.map((o) => (
                <Base.Item
                  key={o.value}
                  value={o.value}
                  disabled={o.disabled}
                  data-slot="select-item"
                  className="ui-choice-item"
                  label={o.label}
                >
                  <Base.ItemText className="ui-choice-label">
                    {o.icon}
                    <span className="min-w-0 [overflow-wrap:anywhere]">{o.label}</span>
                  </Base.ItemText>
                  <Base.ItemIndicator className="ui-choice-check">
                    <Icon name="check" />
                  </Base.ItemIndicator>
                </Base.Item>
              ))}
            </Base.List>
            <Base.ScrollDownArrow className="bottom-0 z-10 flex w-full cursor-default items-center justify-center bg-menu py-1">
              <Icon name="chevronDown" />
            </Base.ScrollDownArrow>
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  )
}
