import type { Engine } from '@plein/canvas-core'
import { useEffect, useState } from 'react'
import { openProviderSettings } from '../../canvas/runStatus'
import { switchMode, useCanvas } from '../../stores/canvas'
import { AssetDownloadButton } from '../../shell/AssetDownloadButton'
import { Button } from '../../ui/Button'
import { goOn, pauseGuide, type Progress, skipStep, type Step, useGuide } from './guide'
import { generateShots } from './actions'
import { acceptShots } from './decide'
import { byBoard } from './film'
import { isBusy, type StudioBoard, type StudioSubject } from './model'
import { Elapsed } from './Elapsed'
import { pendingStage, restoreSeen, useReview } from './review'
import { focusShot, goStage, useStudio } from './store'

const DOING: Record<Step, string> = {
  write: '正在生成故事，约需 1–3 分钟',
  split: '正在拆分镜头，约需 2–4 分钟',
  cast: '正在生成主体图',
  pictures: '正在生成画面',
  videos: '正在生成视频，耗时较长',
  voices: '正在生成配音',
  music: '正在生成配乐',
  film: '正在合成成片',
  done: '',
}

const FAILED: Record<Step, string> = {
  write: '故事生成失败',
  split: '拆分镜头失败',
  cast: '主体图生成失败',
  pictures: '画面生成失败',
  videos: '视频生成失败',
  voices: '配音生成失败',
  music: '配乐生成失败',
  film: '成片合成失败',
  done: '',
}

const NEXT: Record<Step, { say: string; button: string }> = {
  write: { say: '创意已保存，可以生成故事', button: '生成故事' },
  split: { say: '故事已就绪，可以拆分镜头', button: '拆分镜头' },
  cast: { say: '镜头已拆分，可以生成画面', button: '生成全部画面' },
  pictures: { say: '部分镜头缺少画面', button: '继续生成' },
  videos: { say: '画面已全部确认，可以生成视频', button: '生成全部视频' },
  voices: { say: '视频已生成，可以合成成片', button: '合成成片' },
  music: { say: '视频已生成，可以合成成片', button: '合成成片' },
  film: { say: '素材已就绪，可以合成成片', button: '合成成片' },
  done: { say: '成片已完成', button: '' },
}

/** 每一步该看哪一页，跟着进度自动翻过去 */
function follow(step: Step, asked: boolean) {
  if (step === 'write' || step === 'split') switchMode('story')
  else if (step === 'cast') {
    // 自己写的剧本，分好镜头先停在镜头上让人核对
    if (useGuide.getState().until === 'cast') goStage('image')
    else switchMode('subjects')
  } else if (step === 'pictures') goStage('image')
  // 画面刚做好先留在画面页挑；真的开始做视频了再翻过去
  else if (step === 'videos') goStage(asked ? 'video' : 'image')
  else switchMode('film')
}

/** 每一页顶上的一条：创作进度、现在在干什么、接下来只要点哪一个按钮。 */
export function GuideBar({
  engine,
  progress,
  boards,
  subjects,
}: {
  engine: Engine
  progress: Progress
  boards: StudioBoard[]
  subjects: StudioSubject[]
}) {
  const { active, error: halted, starting } = useGuide()
  const mode = useCanvas((s) => s.mode)
  const { step } = progress
  // 一张画面都没有时是第一次生成，不说「继续」
  const next = NEXT[step === 'pictures' && !progress.ready ? 'cast' : step]
  const working = !!active || progress.busy || starting
  // 换模型才能继续的失败，重新打开后也要提示，否则再点一次还是失败
  const error = halted ?? (!working && progress.failure?.shot ? progress.failure : null)
  const stage = useStudio((s) => s.stage)
  const wide = useStudio((s) => s.wide)
  const seen = useReview((s) => s.seen)
  const shots = boards.flatMap((board) => board.shots)
  const undecidedOf = (one: 'image' | 'video') =>
    shots.filter((shot) => pendingStage(shot, seen) === one).length
  const undecided = undecidedOf('image')
  const unseenVideos = undecidedOf('video')
  /** 正在重画的：这时别把旧画面拿去做视频 */
  const redrawing = shots.some(
    (shot) => shot.imageId && !shot.videoId && (isBusy(shot.image) || isBusy(shot.revision)),
  )
  /** 画面定了、还没做视频的：别的镜头还在重画时，它们可以先走一步 */
  const ready = shots.filter(
    (shot) =>
      shot.imageId && !shot.videoId && shot.state !== 'running' && !pendingStage(shot, seen),
  )
  const [sending, setSending] = useState(false)
  const animate = async () => {
    setSending(true)
    if (await generateShots(engine, 'video', byBoard(ready))) goStage('video')
    setSending(false)
  }
  // 自动往下做时带着用户看；用户自己翻到别处后，等下一步开始才再翻
  const animating = step === 'videos' && progress.busy
  useEffect(() => {
    const { active: on, until } = useGuide.getState()
    if (!on || useCanvas.getState().mode === 'flow') return
    // 视频做完或失败时停在当前页，不跳回画面
    if (step === 'videos' && until === 'done' && !animating) return
    follow(step, animating && until === 'done')
  }, [step, animating])
  // 正在细看某一镜时，那里的「就用这个」才是眼前要点的
  const deciding =
    mode === 'shots' && !wide && shots.some((shot) => pendingStage(shot, seen) === stage)
  // 人物没定好样子也能接着画；画面和视频至少要有一个
  const partial =
    halted &&
    (step === 'cast' || (progress.ready > 0 && (step === 'pictures' || step === 'videos')))
  return (
    <section className="studio-guide" aria-label="创作进度">
      {working && !error && <span className="ui-spinner size-4" aria-hidden="true" />}
      <p role="status" className={error ? 'text-danger' : undefined}>
        {error
          ? `${FAILED[step]}：${error.text}`
          : working
            ? step === 'videos' && !active && undecided
              ? `视频正在后台生成，${undecided} 个画面待确认`
              : `${DOING[step]}${progress.total > 1 ? `，已完成 ${progress.ready} / ${progress.total}` : ''}…`
            : step === 'videos' && undecided
              ? `画面已生成，${undecided} 个待确认`
              : step === 'videos' && redrawing
                ? '部分画面正在重新生成'
                : ['voices', 'music', 'film'].includes(step) && unseenVideos
                  ? `视频已生成，${unseenVideos} 个待确认`
                  : step === 'videos' && progress.ready
                    ? `已生成 ${progress.ready} / ${progress.total} 个视频`
                    : progress.empty
                      ? '输入或粘贴剧本后，可以拆分镜头'
                      : next.say}
      </p>
      {step === 'videos' &&
        !error &&
        !active &&
        ready.length > 0 &&
        (undecided > 0 || working || redrawing) && (
          <Button
            variant={redrawing && !working && !deciding ? 'primary' : 'secondary'}
            size="lg"
            busy={sending}
            title="无需等待其他镜头"
            onClick={() => void animate()}
          >
            为已确认的 {ready.length} 个画面生成视频
          </Button>
        )}
      {working && !error ? (
        <>
          {progress.busy && <Elapsed since={progress.since} />}
          {active && (
            <Button
              variant="quiet"
              title="已开始的任务会继续完成，后续步骤暂停"
              onClick={() => pauseGuide()}
            >
              暂停
            </Button>
          )}
        </>
      ) : step === 'done' ? (
        <>
          {unseenVideos > 0 && mode !== 'shots' && (
            <Button variant="secondary" size="lg" onClick={() => goStage('video')}>
              查看 {unseenVideos} 个待确认视频
            </Button>
          )}
          {mode !== 'film' && (
            <Button variant="secondary" size="lg" onClick={() => switchMode('film')}>
              查看成片
            </Button>
          )}
          {progress.filmId && (
            <AssetDownloadButton
              engine={engine}
              assetId={progress.filmId}
              name="成片.mp4"
              label="下载成片"
              className="ui-btn ui-btn-primary ui-btn-lg"
            />
          )}
        </>
      ) : (
        <>
          {partial && (
            <Button variant="secondary" size="lg" onClick={() => skipStep(step)}>
              跳过失败项并继续
            </Button>
          )}
          {error?.shot && (
            <Button
              variant="secondary"
              size="lg"
              onClick={() => {
                const target = shots.find((shot) => shot.shot.id === error.shot)
                if (!target) return
                pauseGuide()
                focusShot(target.key, 'video')
                useStudio.setState({ details: true })
              }}
            >
              更换视频模型
            </Button>
          )}
          {error?.settings && (
            <Button variant="secondary" size="lg" onClick={openProviderSettings}>
              检查设置
            </Button>
          )}
          {!(step === 'videos' && redrawing && !error) && (
            <Button
              variant={deciding ? 'secondary' : 'primary'}
              size="lg"
              disabled={progress.empty}
              onClick={() => {
                // 说了都喜欢，重做过的也换成最新那版再去做视频
                const before = useReview.getState().seen
                if (step === 'videos' && !error) acceptShots(engine, shots, 'image')
                goOn(engine, progress, boards, subjects, { onCancel: () => restoreSeen(before) })
              }}
            >
              {error
                ? '重试'
                : step === 'videos' && undecided
                  ? '全部采用并生成视频'
                  : step === 'videos' && progress.ready
                    ? `生成其余 ${progress.total - progress.ready} 个视频`
                    : next.button}
            </Button>
          )}
        </>
      )}
      {working && !error && progress.total > 1 && (
        <span className="studio-guide-bar" aria-hidden="true">
          <span style={{ transform: `scaleX(${progress.ready / progress.total})` }} />
        </span>
      )}
    </section>
  )
}
