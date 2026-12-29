import { type Engine, isEditableTarget } from '@plein/canvas-core'
import { composingKey } from '@plein/canvas-core/keyboard'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, assetUrls } from '../../api/client'
import { retryWhileSyncPending, syncPendingRetryDelay } from '../../api/syncPending'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Input } from '../../ui/Input'
import { useWindowKeyDown } from '../../ui/useWindowKeyDown'
import { cancelNode } from '../runs/run'
import { Elapsed } from './Elapsed'
import { skipsPicture } from './clip'
import { acceptShots, redoShot } from './decide'
import { aspectOf } from './film'
import { overlayOpen, plainKey } from './keys'
import { failureText, isBusy, studioBoards, shotResult, type StudioShot, takesOf } from './model'
import { markSeen, outdatedVideo } from './review'
import { RetakeTools } from './RetakeTools'
import { ShotMediaMenu } from './ShotMediaMenu'
import { addShotTake, uploadShotMedia } from './shots'
import { focusShot, type Stage, toggleDetails, useStudio } from './store'

/** 看一镜的大图或视频，底下只有一个决定：重做，还是就用这个。其余设置都在右边的「改内容」里。 */
export function ShotStage({
  engine,
  shot,
  stage,
  total,
  waiting,
  keys,
  onNext,
  onStep,
}: {
  engine: Engine
  shot: StudioShot
  stage: Stage
  total: number
  /** 有新的一版还没定 */
  waiting: boolean
  /** 多选时不响应针对单个镜头的快捷键 */
  keys: boolean
  /** 去下一个没定的 */
  onNext(): void
  onStep(delta: number): void
}) {
  const catalog = useCatalog((s) => s.catalog)
  const details = useStudio((s) => s.details)
  const preview = useRef<HTMLElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [comparing, setComparing] = useState(false)
  const [wish, setWish] = useState('')
  const [starting, setStarting] = useState(false)
  const readOnly = engine.doc.readOnly
  const node = shot[stage]
  const revising = stage === 'image' ? shot.revision : undefined
  const takes = takesOf(node, stage)
  const adopted = shotResult(node, stage)?.id
  const newest = takes[0]?.id
  const [viewed, setViewed] = useState<string | undefined>()
  // 新的一版出来就直接看它；正在翻看更早的版本时不打断
  const last = useRef(newest)
  useEffect(() => {
    const before = last.current
    last.current = newest
    if (newest && before !== newest)
      setViewed((now) => (now === undefined || now === before ? newest : now))
  }, [newest])
  const shown =
    takes.find((take) => take.id === (viewed ?? (waiting ? newest : adopted))) ?? takes[0]
  const using = takes.find((take) => take.id === adopted)
  const comparable = !!shown && !!using && shown.id !== using.id
  const compare = comparing && comparable
  const running = isBusy(node) || isBusy(revising)
  const blocked = stage === 'video' && !shot.imageId && !skipsPicture(engine, shot)
  const what = stage === 'image' ? '画面' : '视频'
  const failure = failureText(revising) ?? failureText(node)
  const price = useQuery({
    queryKey: [
      'studio-price',
      node?.id,
      JSON.stringify([node?.params?.prompt, node?.params?.model, node?.run?.id]),
    ],
    enabled: !!node && !running && !blocked,
    retry: retryWhileSyncPending,
    retryDelay: syncPendingRetryDelay,
    queryFn: () => api.nodeInput(useCanvas.getState().canvasId!, node!.id),
  }).data?.price

  const redo = async (instruction?: string, lighting?: string[]) => {
    if (running || starting || blocked || readOnly) return
    setStarting(true)
    const ok = await redoShot(engine, shot, stage, { wish, take: shown?.id, instruction, lighting })
    setStarting(false)
    if (!ok) return
    if (!instruction) setWish('')
    // 交给后台做，直接看下一个
    if (waiting) onNext()
  }
  const accept = () => {
    if (readOnly || !shown) return
    acceptShots(engine, [shot], stage, shown.id)
    if (waiting) onNext()
  }
  /** 用现有的图片或视频作为这一镜的新版本 */
  const place = async (add: () => Promise<void> | void) => {
    setStarting(true)
    try {
      await add()
      // 自己放进去的不用再定一次
      markSeen(
        studioBoards(engine, catalog)
          .flatMap((board) => board.shots)
          .filter((item) => item.key === shot.key),
        stage,
      )
    } catch (error) {
      useCanvas.getState().notify((error as Error).message)
    }
    setStarting(false)
  }
  const upload = (files: Iterable<File>) => {
    const picked = [...files].find((item) => item.type.startsWith(`${stage}/`))
    if (picked && !readOnly) void place(() => uploadShotMedia(engine, shot, stage, picked))
    return !!picked
  }
  useWindowKeyDown(
    (event) => {
      if (!keys || event.repeat) return
      const mod = event.metaKey || event.ctrlKey
      const target = event.target instanceof Element ? event.target : null
      if (mod && event.key === 'Enter') {
        if (event.defaultPrevented || composingKey(event) || overlayOpen()) return
        if (isEditableTarget(target) && !target?.closest('.studio-shot-panel, .studio-decide'))
          return
        event.preventDefault()
        // 正在右侧写内容时先存下再生成
        if (target instanceof HTMLElement) target.blur()
        void redo()
        return
      }
      if (mod || event.altKey || event.shiftKey || !plainKey(event)) return
      // 回车和空格只激活当前控件。用快捷键翻看或对比版本后，焦点移到预览区，回车可直接采用。
      const button = target?.closest('button, a[href], [role="button"]')
      const focusPreview = () => {
        if (button?.matches('.studio-shot-row, .studio-take'))
          preview.current?.focus({ preventScroll: true })
      }
      const key = event.key.toLowerCase()
      if (key === 'arrowleft' || key === 'arrowright') {
        // 版本条从新到旧，往右就是更早的一版
        const at = takes.findIndex((take) => take.id === shown?.id)
        const next = takes[at + (key === 'arrowleft' ? -1 : 1)]
        if (next) {
          setViewed(next.id)
          focusPreview()
        }
      } else if (key === 'c' && (comparable || comparing)) {
        setComparing(!comparing)
        focusPreview()
      } else if (key === 'e' && !readOnly && shown) input.current?.focus()
      else if (key === 'r' && shown) void redo()
      else if (key === 'enter' && !button && (comparable || waiting)) accept()
      else if (key === ' ' && !button && video.current) {
        if (video.current.paused) void video.current.play().catch(() => {})
        else video.current.pause()
      } else return
      event.preventDefault()
    },
    { capture: true },
  )
  const paste = useRef<(event: ClipboardEvent) => void>(() => {})
  paste.current = (event) => {
    if (!keys || readOnly || isEditableTarget(event.target) || overlayOpen()) return
    if (upload(event.clipboardData?.files ?? [])) event.preventDefault()
  }
  useEffect(() => {
    const on = (event: ClipboardEvent) => paste.current(event)
    window.addEventListener('paste', on)
    return () => window.removeEventListener('paste', on)
  }, [])
  return (
    <section ref={preview} tabIndex={-1} className="studio-stage" aria-label={`镜头${what}`}>
      <header className="flex items-center gap-2">
        <Button
          variant="quiet"
          size="sm"
          iconOnly
          aria-label="上一镜"
          disabled={shot.index <= 1}
          onClick={() => onStep(-1)}
        >
          <Icon name="chevronLeft" />
        </Button>
        <h1 className="min-w-0 flex-1 truncate text-center text-lg font-medium">
          <span className="mr-2 text-ink-subtle tabular-nums">{shot.index}</span>
          {shot.title}
        </h1>
        <Button
          variant="quiet"
          size="sm"
          iconOnly
          aria-label="下一镜"
          disabled={shot.index >= total}
          onClick={() => onStep(1)}
        >
          <Icon name="chevronRight" />
        </Button>
        <Button variant="secondary" size="sm" aria-pressed={details} onClick={toggleDetails}>
          <Icon name="sliders" size={14} />
          镜头详情
        </Button>
      </header>
      <div
        className="studio-screen"
        data-file-drop={readOnly ? undefined : ''}
        onDrop={(event) => upload(event.dataTransfer.files)}
      >
        {compare ? (
          <div className="studio-compare">
            {[using, shown].map((take, i) => (
              <figure key={take.id}>
                {stage === 'image' ? (
                  <img alt="" src={assetUrls.variant(take.value.assetId, 'thumb-1024')} />
                ) : (
                  <video
                    muted
                    loop
                    autoPlay
                    playsInline
                    src={assetUrls.original(take.value.assetId)}
                    poster={assetUrls.variant(take.value.assetId, 'poster')}
                  />
                )}
                <figcaption>{i ? '当前查看' : '已采用'}</figcaption>
              </figure>
            ))}
          </div>
        ) : shown ? (
          stage === 'image' ? (
            <button
              type="button"
              className="contents"
              aria-label="放大查看"
              onClick={() =>
                useCanvas.getState().view({
                  kind: 'result',
                  nodeId: node!.id,
                  resultId: shown.id,
                  name: shot.title,
                })
              }
            >
              <img
                key={shown.id}
                alt={shot.title}
                src={assetUrls.variant(shown.value.assetId, 'thumb-1024')}
              />
            </button>
          ) : (
            // oxlint-disable-next-line jsx-a11y/media-has-caption -- 生成片段没有字幕轨
            <video
              ref={video}
              key={shown.id}
              controls
              loop
              autoPlay={waiting}
              playsInline
              src={assetUrls.original(shown.value.assetId)}
              poster={assetUrls.variant(shown.value.assetId, 'poster')}
            />
          )
        ) : stage === 'video' && shot.imageId ? (
          <>
            <img
              alt={shot.title}
              className="opacity-60"
              src={assetUrls.variant(shot.imageId, 'thumb-1024')}
            />
            {!running && (
              <span className="studio-caption">
                {failure ? `生成失败：${failure}` : '本镜画面，尚未生成视频'}
              </span>
            )}
          </>
        ) : (
          <div className="flex max-w-md flex-col items-center gap-3 px-6 text-center">
            <Icon name={stage === 'image' ? 'image' : 'video'} size={24} />
            <p className="text-sm text-ink-muted">
              {running
                ? `正在生成${what}…`
                : blocked
                  ? '需先生成画面，才能生成视频'
                  : (failure ?? `暂无${what}`)}
            </p>
            {blocked && (
              <Button variant="secondary" onClick={() => focusShot(shot.key, 'image')}>
                前往画面
              </Button>
            )}
          </div>
        )}
        {stage === 'image' && shown && !compare && !readOnly && (
          <RetakeTools
            assetId={shown.value.assetId}
            disabled={running || starting}
            onRetake={(instruction, images) => void redo(instruction, images)}
          />
        )}
        {running && (
          <span className="studio-progress" role="status">
            <span className="ui-spinner size-4" />
            {revising && isBusy(revising) ? '正在按要求修改' : node?.run?.message || '生成中'}
            <Elapsed since={(isBusy(revising) ? revising : node)?.run?.startedAt} />
            <Button
              variant="quiet"
              size="xs"
              onClick={() => void cancelNode((isBusy(revising) ? revising : node)!.id)}
            >
              停止
            </Button>
          </span>
        )}
      </div>
      {stage === 'video' && outdatedVideo(shot) && (
        <p className="text-xs text-ink-muted">画面已更新，当前视频基于旧画面，重新生成后同步</p>
      )}
      {shown && failure && !running && <p className="text-xs text-danger">生成失败：{failure}</p>}
      {takes.length > 1 && (
        <div
          className="studio-takes ui-scrollbar"
          role="group"
          aria-label={`${what}版本`}
          data-portrait={aspectOf([shot]) === '9:16' || undefined}
        >
          {takes.map((take, i) => (
            <button
              key={take.id}
              type="button"
              className="studio-take"
              aria-label={`第 ${takes.length - i} 版${take.id === adopted ? '，已采用' : ''}`}
              aria-pressed={take.id === shown?.id}
              onClick={() => setViewed(take.id)}
            >
              <img
                alt=""
                src={assetUrls.variant(
                  take.value.assetId,
                  stage === 'image' ? 'thumb-256' : 'poster',
                )}
              />
              {take.id === adopted && (
                <span className="studio-using">
                  <Icon name="check" size={12} />
                </span>
              )}
            </button>
          ))}
          {comparable && (
            <Button
              variant="quiet"
              size="sm"
              className="self-center"
              aria-pressed={compare}
              onClick={() => setComparing(!comparing)}
            >
              与已采用版本对比
            </Button>
          )}
        </div>
      )}
      {!readOnly && (
        <form
          className="studio-decide"
          onSubmit={(event) => {
            event.preventDefault()
            void redo()
          }}
        >
          {shown ? (
            <>
              <Input
                ref={input}
                className="min-w-0 flex-1"
                aria-label="修改要求"
                placeholder={
                  stage === 'image'
                    ? '输入修改要求，例如：天色调暗。留空则直接重新生成'
                    : '输入修改要求，例如：放慢步行速度。留空则直接重新生成'
                }
                value={wish}
                onChange={(event) => setWish(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') event.currentTarget.blur()
                }}
              />
              <Button
                type="submit"
                variant="secondary"
                size="lg"
                busy={starting}
                disabled={running}
              >
                <Icon name="retry" size={16} />
                {wish.trim() ? '按要求重新生成' : '重新生成'}
                {price && <Price value={price} />}
              </Button>
              {waiting || comparable ? (
                <Button variant={waiting ? 'primary' : 'secondary'} size="lg" onClick={accept}>
                  <Icon name="check" size={16} />
                  采用
                </Button>
              ) : (
                <span className="studio-card-done px-3">
                  <Icon name="check" size={16} />
                  已确认
                </span>
              )}
            </>
          ) : (
            <>
              <span className="flex-1" />
              <Button
                type="submit"
                variant="secondary"
                size="lg"
                busy={starting}
                disabled={running || blocked}
              >
                <Icon name="sparkle" size={16} />
                {stage === 'image' ? '生成画面' : '生成视频'}
                {price && <Price value={price} />}
              </Button>
            </>
          )}
          <ShotMediaMenu
            engine={engine}
            shot={shot}
            stage={stage}
            shown={shown?.value.assetId}
            onUpload={() => file.current?.click()}
            onPick={(asset) => void place(() => addShotTake(engine, shot, stage, asset))}
          />
          {!shown && <span className="flex-1" />}
          <input
            ref={file}
            hidden
            type="file"
            accept={`${stage}/*`}
            onChange={(event) => {
              const picked = [...(event.target.files ?? [])]
              event.target.value = ''
              upload(picked)
            }}
          />
        </form>
      )}
    </section>
  )
}

function Price({ value }: { value: { currency: string; amount: number } }) {
  return (
    <span className="opacity-70 tabular-nums">
      {value.currency === 'CNY' ? '¥' : `${value.currency} `}
      {value.amount.toFixed(2)}
    </span>
  )
}
