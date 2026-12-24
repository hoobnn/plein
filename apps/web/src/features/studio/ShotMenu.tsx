import type { Engine } from '@plein/canvas-core'
import { useState } from 'react'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import type { StudioShot } from './model'
import { addShot, moveShots, removeShots } from './shots'

/** 镜头右上角的「…」：加、复制、挪、删 */
export function ShotMenu({
  engine,
  shot,
  at,
  count,
}: {
  engine: Engine
  shot: StudioShot
  at: number
  count: number
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const pick = (action: () => void) => () => {
    setAnchor(null)
    action()
  }
  return (
    <>
      <button
        type="button"
        className="studio-shot-more"
        aria-label={`第 ${shot.index} 镜的操作`}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        <Icon name="more" />
      </button>
      <AnimatePresence>
        {anchor && (
          <Popover
            anchor={anchor}
            placement="below"
            onClose={() => setAnchor(null)}
            label="镜头操作"
            width={180}
          >
            <Button variant="menu" onClick={pick(() => addShot(engine, shot))}>
              <Icon name="plus" />
              在后方添加镜头
            </Button>
            <Button variant="menu" onClick={pick(() => addShot(engine, shot, true))}>
              <Icon name="copy" />
              复制镜头
            </Button>
            <Button
              variant="menu"
              disabled={at === 0}
              onClick={pick(() => moveShots(engine, [shot], at - 1))}
            >
              <Icon name="arrowUp" />
              前移
            </Button>
            <Button
              variant="menu"
              disabled={at === count - 1}
              onClick={pick(() => moveShots(engine, [shot], at + 2))}
            >
              <Icon name="arrowDown" />
              后移
            </Button>
            <div className="ui-sep" />
            <Button variant="menu" onClick={pick(() => removeShots(engine, [shot]))}>
              <Icon name="trash" />
              删除
            </Button>
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}
