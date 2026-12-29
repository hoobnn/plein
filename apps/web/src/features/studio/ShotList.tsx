import type { Engine } from '@plein/canvas-core'
import { type MouseEvent, useEffect, useRef } from 'react'
import { assetUrls } from '../../api/client'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { seconds, type StudioBoard, type StudioShot } from './model'
import { ShotMenu } from './ShotMenu'
import { addShot } from './shots'
import { useStudio } from './store'
import { usePresets } from '../presets/catalog'
import { shotLine } from './Directing'
import { useShotDrag } from './useShotDrag'

/** 看单镜时左边的窄列表：换一镜、拖动换顺序。 */
export function ShotList({
  engine,
  boards,
  current,
  picked,
  pending,
  onSelect,
}: {
  engine: Engine
  boards: StudioBoard[]
  current: StudioShot
  picked: readonly string[]
  /** 还没定的镜头 */
  pending: readonly StudioShot[]
  onSelect(key: string, event: MouseEvent): void
}) {
  const moves = usePresets().filter((p) => p.kind === 'camera.move')
  const all = boards.flatMap((board) => board.shots)
  const active = useRef<HTMLDivElement>(null)
  const drag = useShotDrag(engine, picked, 'y')
  const readOnly = engine.doc.readOnly
  const waiting = new Set(pending.map((shot) => shot.key))
  useEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest' })
  }, [current.key])
  return (
    <aside className="studio-panel studio-shot-list" aria-label="镜头列表">
      <header className="studio-panel-head">
        <Button variant="quiet" size="sm" onClick={() => useStudio.setState({ wide: true })}>
          <Icon name="chevronLeft" />
          全部镜头
        </Button>
        {pending.length > 0 && (
          <span className="text-xs text-ink-subtle tabular-nums">{pending.length} 个待确认</span>
        )}
      </header>
      <div className="ui-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {boards.map((board) => (
          <section key={board.id} aria-label={board.name}>
            {boards.length > 1 && !!board.shots.length && (
              <h3 className="studio-group">{board.name}</h3>
            )}
            {board.shots.map((shot, at) => (
              <div
                key={shot.key}
                ref={shot.key === current.key ? active : undefined}
                className="studio-shot-item"
                {...drag(board, shot, at)}
              >
                <button
                  type="button"
                  className="studio-shot-row"
                  aria-current={shot.key === current.key ? 'true' : undefined}
                  data-picked={picked.includes(shot.key) || undefined}
                  onClick={(event) => onSelect(shot.key, event)}
                >
                  <span className="studio-thumb">
                    {shot.imageId || shot.videoId ? (
                      <img
                        loading="lazy"
                        alt=""
                        src={
                          shot.imageId
                            ? assetUrls.variant(shot.imageId, 'thumb-256')
                            : assetUrls.variant(shot.videoId!, 'poster')
                        }
                      />
                    ) : (
                      <span className="tabular-nums">{shot.index}</span>
                    )}
                    {shot.state === 'running' && <span className="ui-spinner size-4" />}
                    {waiting.has(shot.key) && (
                      <span className="studio-dot" role="img" aria-label="待确认" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">{shot.title}</span>
                    <span className="block truncate text-xs text-ink-subtle tabular-nums">
                      {shot.index} · {seconds(shot.shot.duration)} 秒 · {shotLine(shot.shot, moves)}
                    </span>
                  </span>
                </button>
                {!readOnly && (
                  <ShotMenu engine={engine} shot={shot} at={at} count={board.shots.length} />
                )}
              </div>
            ))}
          </section>
        ))}
        {!readOnly && (
          <Button
            variant="quiet"
            size="sm"
            className="mt-1 w-full"
            onClick={() => addShot(engine, all.at(-1))}
          >
            <Icon name="plus" size={14} />
            添加镜头
          </Button>
        )}
      </div>
    </aside>
  )
}
