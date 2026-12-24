import type { ReactNode } from 'react'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'

/** 检查器顶上的镜头标题：序号、名字、一行信息，右边前移后移；精剪和样片共用 */
export function ClipHead({
  index,
  count,
  name,
  info,
  onMove,
}: {
  index: number
  count: number
  name: string
  info: ReactNode
  onMove(to: number): void
}) {
  return (
    <div className="seq-clip-head">
      <span className="seq-clip-index">{String(index + 1).padStart(2, '0')}</span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium" title={name}>
          {name}
        </div>
        <div className="text-xs text-ink-subtle tabular-nums">{info}</div>
      </div>
      <span className="flex flex-none">
        <Button
          aria-label="前移"
          title="前移一段"
          variant="quiet"
          size="sm"
          iconOnly
          disabled={index === 0}
          onClick={() => onMove(index - 1)}
        >
          <Icon name="chevronLeft" size={14} />
        </Button>
        <Button
          aria-label="后移"
          title="后移一段"
          variant="quiet"
          size="sm"
          iconOnly
          disabled={index === count - 1}
          onClick={() => onMove(index + 1)}
        >
          <Icon name="chevronRight" size={14} />
        </Button>
      </span>
    </div>
  )
}
