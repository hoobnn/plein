import { Input as BaseInput } from '@base-ui/react/input'
import type { ComponentPropsWithRef } from 'react'
import { cn } from './cn'

/** 保留原生输入、约束校验和 ref，字段状态由 Base UI Field 接管。 */
export function Input({
  density = 'md',
  className,
  ...props
}: ComponentPropsWithRef<'input'> & { density?: 'xs' | 'md' | 'lg' }) {
  return (
    <BaseInput
      className={cn(
        'ui-input',
        density === 'xs' && 'ui-input-xs',
        density === 'lg' && 'ui-input-lg',
        className,
      )}
      {...props}
    />
  )
}
