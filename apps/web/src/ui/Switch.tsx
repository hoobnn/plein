import { Switch as Base } from '@base-ui/react/switch'

/** Nova 开关（Base UI Switch）：保留受控接口；点它不会冒泡到所在的行。 */
export function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onChange(next: boolean): void
}) {
  return (
    <Base.Root
      checked={checked}
      disabled={disabled}
      aria-label={label}
      nativeButton
      render={<button type="button" />}
      onClick={(e) => e.stopPropagation()}
      onCheckedChange={(next) => onChange(next)}
      data-slot="switch"
      className="ui-switch"
    >
      <Base.Thumb data-slot="switch-thumb" className="ui-switch-thumb" />
    </Base.Root>
  )
}
