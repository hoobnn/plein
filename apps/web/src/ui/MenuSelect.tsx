import { composingKey } from '@plein/canvas-core/keyboard'
import { Menu } from '@base-ui/react/menu'
import { Icon } from './icons'
import { useDialogMenu } from './useDialogMenu'

/**
 * 轻量下拉（Base UI Menu）：文字 + ▾ 的安静按钮，弹出单选菜单。用在侧栏、故事板列头这类工具位。
 * 方向键移动、回车选中、Esc 关闭并把焦点还给按钮。
 */
export function MenuSelect<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled = false,
}: {
  value: T
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>
  onChange(value: T): void
  label: string
  disabled?: boolean
}) {
  const current = options.find((o) => o.value === value)
  const menu = useDialogMenu()
  return (
    <Menu.Root modal={false} open={menu.open} onOpenChange={menu.onOpenChange}>
      <Menu.Trigger
        {...menu.triggerProps}
        data-plein-active={menu.open ? '' : undefined}
        onKeyDown={(event) => {
          if (
            menu.open &&
            !composingKey(event.nativeEvent) &&
            (event.metaKey || event.ctrlKey) &&
            ['z', 'y'].includes(event.key.toLowerCase())
          ) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        aria-label={label}
        data-slot="menu-trigger"
        disabled={disabled || !options.length}
        title={current?.label ?? value}
        className="ui-btn ui-btn-quiet ui-btn-sm max-w-full min-w-0"
      >
        <span className="truncate">{current?.label ?? value}</span>
        <span className="ui-disclosure-chevron inline-flex" aria-hidden="true">
          <Icon name="chevronDown" size={12} />
        </span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="isolate z-70"
        >
          <Menu.Popup
            aria-label={label}
            data-slot="menu-content"
            className="ui-menu ui-choice-popup ui-scrollbar w-48"
          >
            <Menu.RadioGroup
              value={value}
              onValueChange={(v: T) => {
                if (v !== value) onChange(v)
              }}
            >
              {options.map((o) => (
                <Menu.RadioItem
                  key={o.value}
                  value={o.value}
                  closeOnClick
                  data-slot="menu-item"
                  disabled={o.disabled}
                  className="ui-choice-item"
                >
                  <span className="ui-choice-label [overflow-wrap:anywhere]">{o.label}</span>
                  <Menu.RadioItemIndicator className="ui-choice-check">
                    <Icon name="check" />
                  </Menu.RadioItemIndicator>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
