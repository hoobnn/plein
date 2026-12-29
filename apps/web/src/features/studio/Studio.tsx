import type { Engine } from '@plein/canvas-core'
import { useEffect, useMemo, useRef } from 'react'
import { useDocVersion } from '../../canvas/hooks'
import { type EditorMode, useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { FilmView } from './FilmView'
import { GuideBar } from './GuideBar'
import { rememberFilm } from './known'
import { watchLayout } from './layout'
import { advance, progressOf, useGuide } from './guide'
import {
  isBusy,
  needsLook,
  type StudioBoard,
  studioBoards,
  type StudioSubject,
  studioSubjects,
} from './model'
import { openReview, pendingStage, useReview } from './review'
import { watchRevisions } from './shots'
import { ShotsView } from './ShotsView'
import { StoryView } from './StoryView'
import { type StudioTab, type TabState, useStudio } from './store'
import { SubjectsView } from './SubjectsView'

/**
 * 工作室：故事、主体、镜头、成片四个页面，读写同一份画布文档。
 * 用户在这里不会看到节点、连线、绑定和序列；画布仍可随时打开。
 */
export function Studio() {
  const engine = useCanvas((s) => s.engine)
  const mode = useCanvas((s) => s.mode)
  // 改好的图要收回镜头里，在画布页也照样收
  useEffect(() => (engine ? watchRevisions(engine) : undefined), [engine])
  useEffect(() => (engine ? watchLayout(engine) : undefined), [engine])
  // 换一张画布，从看全部镜头开始
  useEffect(() => {
    if (engine)
      useStudio.setState({ shot: null, subject: null, stage: 'image', wide: true, tabs: {} })
  }, [engine])
  const guiding = useGuide((s) => !!s.active)
  // 自动往下做时，切到画布页也要继续
  if (!engine || (mode === 'flow' && !guiding)) return null
  return <StudioPage engine={engine} mode={mode} />
}

/** 顶上每一步的状态：几个等用户定、正在做，还是已经做完 */
function tabStates(
  boards: readonly StudioBoard[],
  subjects: readonly StudioSubject[],
  seen: Readonly<Record<string, string>>,
  finished: boolean,
): Partial<Record<StudioTab, TabState>> {
  const shots = boards.flatMap((board) => board.shots)
  if (!shots.length) return {}
  const state = (stage: 'image' | 'video'): TabState | undefined => {
    const waiting = shots.filter((shot) => pendingStage(shot, seen) === stage).length
    if (waiting) return waiting
    if (shots.some((shot) => isBusy(shot[stage]))) return 'busy'
    const made = shots.every((shot) => shot.videoId || (stage === 'image' && shot.imageId))
    return made ? 'done' : undefined
  }
  const cast = subjects.filter(needsLook)
  return {
    story: 'done',
    subjects: cast.some((one) => one.running)
      ? 'busy'
      : cast.every((one) => one.images.length)
        ? 'done'
        : undefined,
    image: state('image'),
    video: state('video'),
    film: finished ? 'done' : undefined,
  }
}

function StudioPage({ engine, mode }: { engine: Engine; mode: EditorMode }) {
  const version = useDocVersion(engine.doc)
  const catalog = useCatalog((s) => s.catalog)
  // oxlint-disable react-hooks/exhaustive-deps -- version 变化即文档变化
  const boards = useMemo(() => studioBoards(engine, catalog), [engine, version, catalog])
  const subjects = useMemo(() => studioSubjects(engine, boards), [engine, boards])
  // oxlint-enable react-hooks/exhaustive-deps
  const canvasId = useCanvas((s) => s.canvasId)
  const synced = useCanvas((s) => s.sync === 'connected')
  useEffect(() => {
    if (canvasId && (synced || boards.length))
      openReview(
        canvasId,
        boards.flatMap((board) => board.shots),
      )
  }, [canvasId, synced, boards])
  // 记下本项目当前的画幅、画风和生成设置，新建下一集时沿用
  const lead = boards[0] ? engine.doc.get(boards[0].id)?.params : undefined
  const film = JSON.stringify([lead?.aspectRatio, lead?.visualStyle, lead?.styleImages])
  useEffect(() => {
    const [aspectRatio, visualStyle, styleImages] = JSON.parse(film) as [
      '9:16' | '16:9' | null,
      string | null,
      string[] | null,
    ]
    if (aspectRatio || visualStyle)
      rememberFilm(engine, {
        aspectRatio: aspectRatio ?? undefined,
        visualStyle: visualStyle ?? undefined,
        styleImages: styleImages ?? undefined,
      })
  }, [engine, film])
  const guide = useGuide()
  const progress = progressOf(engine, boards, subjects, catalog, guide.skipped)
  const seen = useReview((s) => s.seen)
  const tabs = tabStates(boards, subjects, seen, progress?.step === 'done')
  const tabKey = JSON.stringify(tabs)
  useEffect(() => useStudio.setState({ tabs: JSON.parse(tabKey) as typeof tabs }), [tabKey])
  const current = useRef({ progress, boards, subjects })
  current.current = { progress, boards, subjects }
  useEffect(
    () =>
      advance(engine, current.current.progress, current.current.boards, current.current.subjects),
    [engine, version, catalog, guide],
  )
  if (mode === 'flow') return null
  return (
    <main className="studio" data-guided={(progress && !engine.doc.readOnly) || undefined}>
      {progress && !engine.doc.readOnly && (
        <GuideBar engine={engine} progress={progress} boards={boards} subjects={subjects} />
      )}
      {mode === 'story' && <StoryView engine={engine} boards={boards} progress={progress} />}
      {mode === 'subjects' && <SubjectsView engine={engine} subjects={subjects} />}
      {mode === 'shots' && <ShotsView engine={engine} boards={boards} subjects={subjects} />}
      {mode === 'film' && <FilmView engine={engine} boards={boards} />}
    </main>
  )
}
