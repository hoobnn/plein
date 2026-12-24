import type { Engine } from '@plein/canvas-core'
import { type MouseEvent, type SyntheticEvent, useEffect, useRef, useState } from 'react'
import { assetUrls } from '../../api/client'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Segmented } from '../../ui/Segmented'
import { cancelNode } from '../runs/run'
import { skipsPicture } from './clip'
import { acceptShots, redoShot } from './decide'
import { aspectOf } from './film'
import { failureText, isBusy, seconds, type StudioBoard, type StudioShot } from './model'
import { newestOf, outdatedVideo } from './review'
import { ShotMenu } from './ShotMenu'
import { addShot } from './shots'
import type { Stage } from './store'
import { useShotDrag } from './useShotDrag'

/**
 * 「画面」「视频」页的主界面：全部镜头摊开，喜欢的点「就用这个」，不喜欢的点「重做」。
 * 重做在后台跑，不用等；点图看大图、说哪里要改。
 */
export function ShotGrid({
  engine,
  boards,
  stage,
  current,
  picked,
  pending,
  selecting,
  onSelecting,
  onOpen,
  onPick,
  onPickAll,
}: {
  engine: Engine
  boards: StudioBoard[]
  stage: Stage
  current: StudioShot
  picked: readonly string[]
  pending: readonly StudioShot[]
  /** 多选中：点镜头是勾选，不是打开 */
  selecting: boolean
  onSelecting(on: boolean): void
  onOpen(key: string): void
  onPick(key: string, event?: MouseEvent): void
  onPickAll(): void
}) {
  const all = boards.flatMap((board) => board.shots)
  const [only, setOnly] = useState(false)
  const drag = useShotDrag(engine, picked, 'x')
  const portrait =
    (all.some((shot) => shot.image)
      ? aspectOf(all)
      : engine.doc.get(boards[0]?.id ?? '')?.params?.aspectRatio) === '9:16'
  const readOnly = engine.doc.readOnly
  const waiting = new Set(pending.map((shot) => shot.key))
  const busy = all.filter((shot) => working(shot, stage)).length
  const done = all.filter(
    (shot) => newestOf(shot, stage) && !waiting.has(shot.key) && !working(shot, stage),
  ).length
  // 全定完就回到看全部，不留一页空白
  const filtered = only && pending.length > 0
  return (
    <section className="studio-board" aria-label={stage === 'image' ? '全部画面' : '全部视频'}>
      <header className="studio-board-head">
        <p className="text-sm text-ink-muted tabular-nums" role="status">
          {all.length} 个镜头
          {done > 0 && ` · ${done} 个已确认`}
          {busy > 0 && ` · ${busy} 个生成中`}
        </p>
        <span className="flex-1" />
        {pending.length > 0 && !selecting && (
          <>
            <Segmented
              label="筛选"
              value={filtered ? 'pending' : 'all'}
              onChange={(value) => setOnly(value === 'pending')}
              options={[
                { value: 'all', label: '全部' },
                { value: 'pending', label: `待确认 ${pending.length}` },
              ]}
            />
            {!readOnly && (
              <Button variant="secondary" onClick={() => acceptShots(engine, pending, stage)}>
                <Icon name="check" size={16} />
                全部采用
              </Button>
            )}
          </>
        )}
        {selecting && (
          <Button variant="quiet" onClick={onPickAll}>
            全选
          </Button>
        )}
        {!readOnly && all.length > 1 && (
          <Button variant="quiet" aria-pressed={selecting} onClick={() => onSelecting(!selecting)}>
            {selecting ? '完成' : '批量编辑'}
          </Button>
        )}
      </header>
      <div className="ui-scrollbar min-h-0 flex-1 overflow-y-auto">
        {boards.map((board) => (
          <section key={board.id} aria-label={board.name}>
            {boards.length > 1 && !!board.shots.length && (
              <h3 className="studio-group">{board.name}</h3>
            )}
            <div className="studio-cards" data-portrait={portrait || undefined}>
              {board.shots.map((shot, at) =>
                filtered && !waiting.has(shot.key) ? null : (
                  <div key={shot.key} className="studio-card" {...drag(board, shot, at)}>
                    <Card
                      engine={engine}
                      shot={shot}
                      stage={stage}
                      waiting={waiting.has(shot.key)}
                      current={shot.key === current.key}
                      picked={picked.includes(shot.key)}
                      selecting={selecting}
                      onOpen={() => onOpen(shot.key)}
                      onPick={(event) => onPick(shot.key, event)}
                    />
                    {!readOnly && !selecting && (
                      <ShotMenu engine={engine} shot={shot} at={at} count={board.shots.length} />
                    )}
                  </div>
                ),
              )}
              {!readOnly && !filtered && !selecting && board === boards.at(-1) && (
                <button
                  type="button"
                  className="studio-card-add"
                  onClick={() => addShot(engine, all.at(-1))}
                >
                  <Icon name="plus" size={20} />
                  添加镜头
                </button>
              )}
            </div>
          </section>
        ))}
      </div>
    </section>
  )
}

/** 模型给的尺寸常和画幅差几个像素：差得不多就铺满，免得露出细边；差得多照样完整显示 */
const fill = ({ currentTarget: img }: SyntheticEvent<HTMLImageElement>) => {
  const box = img.clientWidth / img.clientHeight
  const own = img.naturalWidth / img.naturalHeight
  img.style.objectFit = Math.abs(Math.log(own / box)) < 0.06 ? 'cover' : ''
}

const working = (shot: StudioShot, stage: Stage) =>
  isBusy(shot[stage]) || (stage === 'image' && isBusy(shot.revision))

function Card({
  engine,
  shot,
  stage,
  waiting,
  current,
  picked,
  selecting,
  onOpen,
  onPick,
}: {
  engine: Engine
  shot: StudioShot
  stage: Stage
  waiting: boolean
  current: boolean
  picked: boolean
  selecting: boolean
  onOpen(): void
  onPick(event: MouseEvent): void
}) {
  const [starting, setStarting] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (current) button.current?.scrollIntoView({ block: 'nearest' })
  }, [current])
  const node = shot[stage]
  const running = working(shot, stage)
  // 没定的给看新做的那版，定了的给看正在用的
  const adopted = stage === 'image' ? shot.imageId : shot.videoId
  const media = waiting ? newestOf(shot, stage)?.value.assetId : adopted
  const failure = running ? undefined : failureText(node)
  const readOnly = engine.doc.readOnly
  const stale = stage === 'video' && outdatedVideo(shot)
  const blocked = stage === 'video' && !shot.imageId && !skipsPicture(engine, shot)
  const redo = async () => {
    setStarting(true)
    await redoShot(engine, shot, stage)
    setStarting(false)
  }
  return (
    <>
      <button
        ref={button}
        type="button"
        className="studio-card-media"
        aria-label={`第 ${shot.index} 镜 ${shot.title}`}
        aria-current={current ? 'true' : undefined}
        aria-pressed={selecting ? picked : undefined}
        data-picked={picked || undefined}
        onClick={(event) =>
          selecting || event.metaKey || event.ctrlKey || event.shiftKey ? onPick(event) : onOpen()
        }
      >
        {media ? (
          stage === 'image' ? (
            <img loading="lazy" alt="" src={assetUrls.variant(media, 'thumb-1024')} onLoad={fill} />
          ) : (
            <Clip id={media} />
          )
        ) : shot.imageId && stage === 'video' ? (
          <img
            loading="lazy"
            alt=""
            className="opacity-40"
            src={assetUrls.variant(shot.imageId, 'thumb-1024')}
            onLoad={fill}
          />
        ) : (
          <span className="studio-card-text">{shot.shot.description || '暂无描述'}</span>
        )}
        {running && (
          <span className="studio-card-busy">
            <span className="ui-spinner size-4" />
            {media ? '重新生成中' : '生成中'}
          </span>
        )}
        {selecting ? (
          <span className="studio-tick" data-on={picked || undefined}>
            {picked && <Icon name="check" size={12} />}
          </span>
        ) : (
          waiting && !running && <span className="studio-dot" role="img" aria-label="待确认" />
        )}
      </button>
      <p className="studio-card-title">
        <span className="text-ink-subtle tabular-nums">{shot.index}</span>
        <span className="min-w-0 flex-1 truncate">{shot.title}</span>
        <span className="text-xs text-ink-subtle tabular-nums">
          {seconds(shot.shot.duration)} 秒
        </span>
      </p>
      {failure && (
        <p className="truncate px-1 text-xs text-danger" title={failure}>
          {failure}
        </p>
      )}
      {!readOnly && !selecting && (
        <div className="studio-card-actions">
          {running ? (
            <Button
              variant="quiet"
              size="sm"
              onClick={() => void cancelNode((isBusy(shot.revision) ? shot.revision : node)!.id)}
            >
              停止
            </Button>
          ) : waiting ? (
            <>
              <Button variant="quiet" size="sm" busy={starting} onClick={() => void redo()}>
                <Icon name="retry" size={14} />
                重新生成
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => acceptShots(engine, [shot], stage)}
              >
                <Icon name="check" size={14} />
                采用
              </Button>
            </>
          ) : media ? (
            <>
              {stale ? (
                <span className="studio-card-done">画面已更新</span>
              ) : (
                <span className="studio-card-done">
                  <Icon name="check" size={14} />
                  已确认
                </span>
              )}
              <Button variant="quiet" size="sm" busy={starting} onClick={() => void redo()}>
                重新生成
              </Button>
            </>
          ) : blocked ? (
            <span className="text-xs text-ink-subtle">需先生成画面</span>
          ) : (
            <Button variant="secondary" size="sm" busy={starting} onClick={() => void redo()}>
              {failure ? '重试' : stage === 'image' ? '生成画面' : '生成视频'}
            </Button>
          )}
        </div>
      )}
    </>
  )
}

/** 指针放上去就播，移开就停；不自动全部播放 */
function Clip({ id }: { id: string }) {
  const [playing, setPlaying] = useState(false)
  return (
    <span
      className="contents"
      onPointerEnter={() => setPlaying(true)}
      onPointerLeave={() => setPlaying(false)}
    >
      {playing ? (
        <video
          muted
          loop
          autoPlay
          playsInline
          src={assetUrls.original(id)}
          poster={assetUrls.variant(id, 'poster')}
        />
      ) : (
        <>
          <img loading="lazy" alt="" src={assetUrls.variant(id, 'poster')} onLoad={fill} />
          <span className="studio-card-play">
            <Icon name="play" size={14} />
          </span>
        </>
      )}
    </span>
  )
}
