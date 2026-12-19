import { Button as BaseButton } from '@base-ui/react/button'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentPropsWithRef } from 'react'
import { cn } from './cn'

export const buttonStyles = cva('', {
  variants: {
    variant: {
      plain: 'ui-btn',
      primary: 'ui-btn ui-btn-primary',
      secondary: 'ui-btn ui-btn-secondary',
      quiet: 'ui-btn ui-btn-quiet',
      danger: 'ui-btn ui-btn-danger',
      destructive: 'ui-btn ui-btn-danger-solid',
      toolbar: 'ui-bar-btn',
      menu: 'ui-menu-item',
    },
    size: { xs: 'ui-btn-xs', sm: 'ui-btn-sm', md: '', lg: 'ui-btn-lg' },
    iconOnly: { true: 'ui-icon-btn' },
  },
  defaultVariants: { variant: 'plain' },
})

/** 同一组素材操作可放在画布工具条上，也可内嵌在生成器里。 */
export const mediaButton = {
  bar: { variant: 'toolbar' },
  inline: { variant: 'quiet', size: 'sm' },
} as const

export function Button({
  variant,
  size,
  iconOnly,
  busy,
  type = 'button',
  disabled,
  children,
  className,
  ...props
}: ComponentPropsWithRef<'button'> & VariantProps<typeof buttonStyles> & { busy?: boolean }) {
  return (
    <BaseButton
      type={type}
      className={cn(buttonStyles({ variant, size, iconOnly }), className)}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...props}
    >
      {busy && <span className="ui-spinner size-4" aria-hidden="true" />}
      {(!iconOnly || !busy) && children}
    </BaseButton>
  )
}
