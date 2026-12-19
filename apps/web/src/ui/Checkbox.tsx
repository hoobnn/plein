import { Checkbox as Base } from '@base-ui/react/checkbox'
import { Icon } from './icons'

/** 与 Base UI CheckboxGroup 配合处理全选、半选以及键盘操作。 */
export function Checkbox(props: Omit<Base.Root.Props, 'className' | 'children'>) {
  return (
    <Base.Root className="ui-checkbox" {...props}>
      <Base.Indicator className="ui-checkbox-indicator">
        <Icon name="check" size={14} />
      </Base.Indicator>
    </Base.Root>
  )
}
