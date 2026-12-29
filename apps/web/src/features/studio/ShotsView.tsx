import type { Engine } from '@plein/canvas-core'
import { type MouseEvent, useRef, useState } from 'react'
import { switchMode } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { EmptyState } from '../../ui/EmptyState'
import { useWindowKeyDown } from '../../ui/useWindowKeyDown'
import { plainKey } from './keys'
import type { StudioBoard, StudioSubject } from './model'
import { pendingStage, useReview } from './review'
import { ShotGrid } from './ShotGrid'
import { ShotList } from './ShotList'
import { BatchPanel, ShotPanel } from './ShotPanel'
import { addShot, moveShots, removeShots } from './shots'
import { ShotStage } from './ShotStage'
import { focusShot, useStudio } from './store'

/**
 * 「画面」和「视频」两页：先摊开全部镜头挑，点开一镜再细看。
 * 两页是同一套布局，一次只定一件事。
 */
export function ShotsView({
  engine,
  boards,
  subjects,
}: {
  engine: Engine
  boards: StudioBoard[]
  subjects: StudioSubject[]
}) {
  const all = boards.flatMap((board) => board.shots)
  const selected = useStudio((s) => s.shot)
  const stage = useStudio((s) => s.stage)
  const wide = useStudio((s) => s.wide)
  const details = useStudio((s) => s.details)
  const seen = useReview((s) => s.seen)
  const current = all.find((shot) => shot.key === selected) ?? all[0]
  const [picked, setPicked] = useState<string[]>([])
  const [selecting, setSelecting] = useState(false)
  /** 连选的起点 */
  const anchor = useRef<string | undefined>(undefined)
  const pickedKeys = new Set(picked)
  const targets = all.filter((shot) => pickedKeys.has(shot.key))
  const many = targets.length > 0
  const pending = all.filter((shot) => pendingStage(shot, seen) === stage)
  const clear = () => {
    setPicked([])
    setSelecting(false)
  }
  const select = (key: string) => {
    anchor.current = key
    clear()
    useStudio.getState().selectShot(key)
  }
  const extend = (key: string) => {
    const from = all.findIndex((shot) => shot.key === (anchor.current ?? current?.key))
    const to = all.findIndex((shot) => shot.key === key)
    if (from < 0 || to < 0) return select(key)
    anchor.current = all[from]!.key
    setPicked(all.slice(Math.min(from, to), Math.max(from, to) + 1).map((shot) => shot.key))
    useStudio.getState().selectShot(key)
  }
  const toggle = (key: string) => {
    // 点「选几个」后从零开始勾；直接按住修饰键点，则连同正在看的那一镜
    const now = many ? targets.map((shot) => shot.key) : selecting || !current ? [] : [current.key]
    const next = now.includes(key) ? now.filter((item) => item !== key) : [...now, key]
    setPicked(next)
    anchor.current = key
    useStudio.getState().selectShot(key)
  }
  const pick = (key: string, event?: MouseEvent) => (event?.shiftKey ? extend(key) : toggle(key))
  /** 从当前这一镜往后找下一个没定的，到头再从头找；都定完就回去看全部 */
  const nextPending = () => {
    const at = all.findIndex((shot) => shot.key === current?.key)
    const now = useReview.getState().seen
    const next = [...all.slice(at + 1), ...all.slice(0, at + 1)].find(
      (shot) => pendingStage(shot, now) === stage,
    )
    if (!next) return useStudio.setState({ wide: true })
    select(next.key)
    focusShot(next.key, stage)
  }
  /** 摊开时上下键按一行几个跳 */
  const columns = () => {
    const grid = wide && document.querySelector('.studio-cards')
    return grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 1
  }
  const neighbor = (delta: number) =>
    all[all.findIndex((shot) => shot.key === current?.key) + delta]?.key
  const step = (delta: number) => {
    const next = neighbor(delta)
    if (next) select(next)
  }
  useWindowKeyDown(
    (event) => {
      if (!current || !plainKey(event)) return
      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const edits = !engine.doc.readOnly
      const vertical = key === 'arrowup' ? -1 : key === 'arrowdown' ? 1 : 0
      if (vertical && !mod) {
        if (event.altKey) {
          // 多选时整组一起挪；跨了两份分镜就不挪
          const board = boards.find((item) => item.id === current.boardId)!
          const group = many ? targets : [current]
          const places = group.map((shot) => board.shots.findIndex((s) => s.key === shot.key))
          if (edits && !places.includes(-1))
            moveShots(engine, group, vertical < 0 ? places[0]! - 1 : places.at(-1)! + 2)
        } else if (event.shiftKey) {
          const next = neighbor(vertical * columns())
          if (next) extend(next)
        } else step(vertical * columns())
      } else if (event.altKey || event.shiftKey) return
      else if (mod && key === 'a') setPicked(all.map((shot) => shot.key))
      else if (mod && key === 'd') {
        if (edits && !many && !event.repeat) addShot(engine, current, true)
      } else if (mod) return
      else if (key === 'escape' && (many || selecting)) clear()
      else if (key === 'escape' && !wide) useStudio.setState({ wide: true })
      else if (key === 'g') useStudio.setState({ wide: !wide })
      else if (key === 'q' && pending.length) nextPending()
      else if (wide && (key === 'arrowleft' || key === 'arrowright'))
        step(key === 'arrowleft' ? -1 : 1)
      else if (
        wide &&
        key === 'enter' &&
        !many &&
        !(event.target instanceof Element && event.target.closest('button'))
      )
        focusShot(current.key, stage)
      else if (key === 'n' && edits && !event.repeat)
        addShot(engine, many ? targets.at(-1) : current)
      else if ((key === 'backspace' || key === 'delete') && edits && !event.repeat)
        removeShots(engine, many ? targets : [current])
      else return
      event.preventDefault()
    },
    { capture: true },
  )
  if (!current)
    return (
      <EmptyState
        fill
        icon="video"
        title="暂无镜头"
        hint="编写故事后可自动拆分镜头，也可以手动添加。"
        action={
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => switchMode('story')}>
              编写故事
            </Button>
            {!engine.doc.readOnly && (
              <Button variant="secondary" onClick={() => addShot(engine)}>
                添加镜头
              </Button>
            )}
          </div>
        }
      />
    )
  return (
    <div className="studio-shots">
      {wide ? (
        <ShotGrid
          engine={engine}
          boards={boards}
          stage={stage}
          current={current}
          picked={picked}
          pending={pending}
          selecting={selecting || many}
          onSelecting={(on) => (on ? setSelecting(true) : clear())}
          onOpen={(key) => {
            select(key)
            focusShot(key, stage)
          }}
          onPick={pick}
          onPickAll={() => setPicked(all.map((shot) => shot.key))}
        />
      ) : (
        <>
          <ShotList
            engine={engine}
            boards={boards}
            current={current}
            picked={picked}
            pending={pending}
            onSelect={(key, event) =>
              event.shiftKey || event.metaKey || event.ctrlKey ? pick(key, event) : select(key)
            }
          />
          <ShotStage
            key={`${current.key}:${stage}`}
            engine={engine}
            shot={current}
            stage={stage}
            total={all.length}
            waiting={pendingStage(current, seen) === stage}
            keys={!many}
            onNext={nextPending}
            onStep={step}
          />
        </>
      )}
      {many ? (
        <BatchPanel
          engine={engine}
          shots={targets}
          total={all.length}
          stage={stage}
          onClose={clear}
        />
      ) : (
        !wide &&
        details && (
          <ShotPanel
            key={`panel:${current.key}:${stage}`}
            engine={engine}
            shot={current}
            all={all}
            stage={stage}
            subjects={subjects}
          />
        )
      )}
    </div>
  )
}
