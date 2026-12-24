import type { Engine } from '@plein/canvas-core'
import { useState } from 'react'
import { useEngineVersion } from '../canvas/hooks'
import { useCanvas } from '../stores/canvas'
import { Button } from '../ui/Button'
import { MOD } from '../ui/keys'
import { Icon } from '../ui/icons'
import { dismissShortcutHint, shouldShowShortcutHint } from './hintStorage'

/** 首次进入画布时一条轻量的快捷键提示，贴在顶部居中；选中元素时让位，关闭后不再出现 */
export function ShortcutHint() {
  const [visible, setVisible] = useState(shouldShowShortcutHint)
  const engine = useCanvas((s) => s.engine)
  if (!visible || !engine) return null
  return <Hint engine={engine} onClose={() => setVisible(false)} />
}

function Hint({ engine, onClose }: { engine: Engine; onClose(): void }) {
  useEngineVersion(engine)
  // 空画布中央已有同样的说明；选中元素时顶部要放它的工具条，先让开
  if (engine.selection.values().length || !engine.contentBounds()) return null
  return (
    <div
      role="note"
      aria-label="画布快捷操作提示"
      className="ui-float pointer-events-auto fixed top-14 left-1/2 z-20 flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-3 rounded-full py-tight pr-related pl-4 text-xs text-ink-muted max-sm:hidden"
    >
      <span className="min-w-0 truncate">
        右键拖动平移 · <span className="ui-keycap">Tab</span> 添加节点 ·{' '}
        <span className="ui-keycap">{MOD} K</span> 命令面板 · <span className="ui-keycap">?</span>{' '}
        全部快捷键
      </span>
      <Button
        size="sm"
        iconOnly
        className="ui-btn-ghost"
        aria-label="关闭快捷键提示"
        onClick={() => {
          dismissShortcutHint()
          onClose()
        }}
      >
        <Icon name="x" size={14} />
      </Button>
    </div>
  )
}
