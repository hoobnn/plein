import { composingKey } from '@plein/canvas-core/keyboard'
import {
  creativeReviewTarget,
  currentResult,
  rejectedCandidateReview,
  type NodeResult,
} from '@plein/doc'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { assetUrls } from '../api/client'
import { useCanvas } from '../stores/canvas'
import { useCatalog } from '../stores/catalog'
import { outlineFullTitle } from '../canvas/outline'
import { Button } from '../ui/Button'
import { Icon } from '../ui/icons'
import { Modal, ModalHeader } from '../ui/Modal'
import { Select } from '../ui/Select'
import { Slider } from '../ui/Slider'
import { AnimatePresence, useOverlayClosing } from '../ui/motion'
import { CreativeReviewForm } from '../features/storyboard/CreativeReviewForm'
import { useStale } from '../features/runs/stale'
import { CandidateInputEvidence } from './CandidateInputEvidence'
import { currentReviewCandidates, isCurrentReview, runReviewAction } from './reviewActions'

/**
 * 审片状态只在浮层里；只有明确采用才写文档。
 * 浮层里用的是 m 组件，必须在打开处给出 Motion 特性来源：缺了这一层，m 拿不到渲染器，
 * 只能把初始帧（opacity 0）留在面板上，浮层看不见却还在播放和挡点击。
 * AnimatePresence 自带 LazyMotion 宿主，同时提供关闭态，让媒体在移除前先停下。
 */
export function Viewer() {
  const viewer = useCanvas((s) => s.viewer)
  // 关闭后退场动画还没播完就重开同一结果时，AnimatePresence 会按 key 复用退场中的旧审片，
  // 连平移、缩放状态一起带回来；每次从关闭到打开都换一个序号，保证重开是全新状态。
  const [opens, setOpens] = useState({ open: !!viewer, count: 0 })
  if (!!viewer !== opens.open) setOpens({ open: !!viewer, count: opens.count + (viewer ? 1 : 0) })
  return (
    <AnimatePresence>
      {viewer && (
        <Review
          key={`${opens.count}/${viewer.nodeId ?? ''}/${viewer.resultId ?? viewer.assetId}`}
          viewer={viewer}
        />
      )}
    </AnimatePresence>
  )
}

type View = NonNullable<ReturnType<typeof useCanvas.getState>['viewer']>

function Review({ viewer }: { viewer: View }) {
  const engine = useCanvas((s) => s.engine)
  const localAssets = useCanvas((s) => s.localAssetUrls)
  const originalUrl = (id: string) => localAssets?.get(id) ?? assetUrls.original(id)
  const canvasId = useCanvas((s) => s.canvasId)
  const [actionError, setActionError] = useState<string | null>(null)
  const controls = useRef<HTMLDivElement>(null)
  const focusControls = () => controls.current?.focus({ preventScroll: true })
  const doc = engine?.doc
  useSyncExternalStore(
    (fn) => doc?.subscribe(fn) ?? (() => {}),
    () => doc?.get(viewer.nodeId ?? '') ?? null,
  )
  const element = doc?.get(viewer.nodeId ?? '')
  const catalog = useCatalog((s) => s.catalog)
  const liveName = element && doc ? outlineFullTitle(doc, element, catalog) : null
  const [knownName, setKnownName] = useState(viewer.name)
  if (liveName !== null && liveName !== knownName) setKnownName(liveName)
  const name = liveName ?? knownName
  const stale = useStale((s) => s.nodes.has(viewer.nodeId ?? ''))
  const [port] = useState(() => element?.results?.find((r) => r.id === viewer.resultId)?.port)
  const candidates = element?.results?.filter((r) => r.port === port) ?? []
  const [selected, setSelected] = useState(viewer.resultId)
  const [compare, setCompare] = useState('')
  const [comparisonNotice, setComparisonNotice] = useState<string | null>(null)
  const [comparison, setComparison] = useState<'side' | 'slider'>('side')
  const [split, setSplit] = useState(50)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const drag = useRef<{
    pointerId: number
    target: HTMLElement
    x: number
    y: number
    px: number
    py: number
  } | null>(null)
  const [dragging, setDragging] = useState(false)
  const stopDrag = useCallback(() => {
    const active = drag.current
    drag.current = null
    setDragging(false)
    if (active?.target.hasPointerCapture(active.pointerId))
      active.target.releasePointerCapture(active.pointerId)
  }, [])
  useEffect(() => {
    window.addEventListener('blur', stopDrag)
    return () => {
      window.removeEventListener('blur', stopDrag)
      stopDrag()
    }
  }, [stopDrag])
  const [imageLoads, setImageLoads] = useState<
    Record<string, { attempt: number; failed: boolean }>
  >({})
  const result = candidates.find((r) => r.id === selected)
  const value = result?.value
  const kind = value?.type ?? viewer.kind
  const assetId = value && 'assetId' in value ? value.assetId : viewer.assetId
  const comparisonTarget = candidates.find((r) => r.id === compare)
  const other =
    comparisonTarget?.id !== selected && comparisonTarget?.value.type === 'image'
      ? comparisonTarget
      : undefined
  const otherId = other?.value.type === 'image' ? other.value.assetId : undefined
  useEffect(() => stopDrag(), [selected, compare, comparison, assetId, otherId, kind, stopDrag])
  useEffect(() => {
    if (!compare) return
    const notice = !comparisonTarget
      ? '对比候选已移除，已退出对比。'
      : comparisonTarget.value.type !== 'image'
        ? '对比候选已不再是图片，已退出对比。'
        : compare === selected
          ? '当前候选与对比候选相同，已退出对比。'
          : null
    if (notice) {
      setCompare('')
      setComparisonNotice(notice)
    }
  }, [compare, comparisonTarget, selected])
  const imageKey = `a:${assetId ?? ''}`
  const otherImageKey = `b:${otherId ?? ''}`
  const imageLabels = new Map<string, string>()
  if (assetId) imageLabels.set(imageKey, otherId ? '候选 A' : '图片')
  if (otherId) imageLabels.set(otherImageKey, '候选 B')
  const imageEvents = (id: string) => {
    const attempt = imageLoads[id]?.attempt ?? 0
    const status = (failed: boolean) =>
      setImageLoads((old) => {
        if ((old[id]?.attempt ?? 0) !== attempt || !!old[id]?.failed === failed) return old
        return { ...old, [id]: { attempt, failed } }
      })
    return { onError: () => status(true), onLoad: () => status(false) }
  }
  const adopted = element && result && currentResult(element, result.port)?.id === result.id
  const rejected = result && rejectedCandidateReview(element, result.id)
  const close = () => {
    if (!isCurrentReview({ engine, canvasId, viewer })) return
    stopDrag()
    useCanvas.getState().view(null)
  }
  const step = (delta: number) => {
    if (!isCurrentReview({ engine, canvasId, viewer })) return
    const latest = currentReviewCandidates({ engine, canvasId, viewer }, port)
    if (!latest.length) return
    if (latest.length === 1 && latest[0]!.id === selected) {
      setSelected(latest[0]!.id)
      return
    }
    setActionError(null)
    stopDrag()
    setComparisonNotice(null)
    setSelected((current) => {
      const i = latest.findIndex((r) => r.id === current)
      const start = i >= 0 ? i : delta > 0 ? -1 : 0
      return latest[(start + delta + latest.length) % latest.length]!.id
    })
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }
  const act = (action: 'adopt' | 'locate') => {
    const target = { engine, canvasId, viewer, result }
    const error = runReviewAction(target, action)
    if (!isCurrentReview(target)) return
    setActionError(error)
    if (!error && action === 'locate') close()
  }
  const adopt = () => act('adopt')
  const label = (r: NodeResult) =>
    `候选 ${candidates.indexOf(r) + 1}${currentResult(element!, r.port)?.id === r.id ? ' · 已采用' : ''}`
  return (
    <Modal label={`查看「${name}」`} onClose={close} top isolateKeys className="h-9/10 max-w-none">
      <div
        ref={controls}
        role="group"
        aria-label="候选审片操作"
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col"
        onPointerDown={(e) => {
          if (
            !(e.target as HTMLElement).closest(
              'button,a,[role=button],input,textarea,select,[contenteditable],video,audio,[data-review-text]',
            )
          )
            e.currentTarget.focus({ preventScroll: true })
        }}
        onKeyDown={(e) => {
          if (composingKey(e.nativeEvent) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey)
            return
          const target = e.target as HTMLElement
          if (
            target.closest(
              'input,textarea,select,[contenteditable],video,audio,[data-review-text],[data-review-node]',
            )
          )
            return
          if (e.key === 'ArrowLeft') {
            e.preventDefault()
            e.stopPropagation()
            step(-1)
          }
          if (e.key === 'ArrowRight') {
            e.preventDefault()
            e.stopPropagation()
            step(1)
          }
          if (e.key === 'Enter') {
            if (!candidates.length || target.closest('button,a,[role=button]')) return
            e.preventDefault()
            e.stopPropagation()
            adopt()
          }
        }}
      >
        <ModalHeader title={name} onClose={close}>
          {candidates.length > 0 && (
            <>
              <Button
                aria-label="预览上一个候选"
                title="上一个候选（←）"
                disabled={candidates.length === 1 && !!result}
                variant="quiet"
                iconOnly
                onClick={() => step(-1)}
              >
                <Icon name="chevronLeft" />
              </Button>
              <span className="text-xs text-ink-muted">
                {result ? label(result) : '候选已移除'} / {candidates.length}
              </span>
              <Button
                aria-label="预览下一个候选"
                title="下一个候选（→）"
                disabled={candidates.length === 1 && !!result}
                variant="quiet"
                iconOnly
                onClick={() => step(1)}
              >
                <Icon name="chevronRight" />
              </Button>
              <Button
                disabled={!result || adopted || doc?.readOnly}
                variant="primary"
                title={adopted ? '下游正在使用这个候选' : '采用此候选（Enter），下游改用它'}
                onClick={adopt}
              >
                {adopted ? '已采用' : '采用此候选'}
              </Button>
              <Button variant="secondary" onClick={() => act('locate')}>
                定位来源
              </Button>
            </>
          )}
        </ModalHeader>
        {actionError && (
          <p role="alert" className="border-b border-line px-4 py-2 text-sm text-ink-muted">
            {actionError}
          </p>
        )}
        {viewer.nodeId && !element && !actionError && (
          <p role="status" className="border-b border-line px-4 py-2 text-sm text-ink-muted">
            来源节点已删除，恢复节点后可继续审片。
          </p>
        )}
        {/* 验收与输入对照收起时并排一行，把高度留给画面；展开的那个占整行 */}
        {element && result && (
          <div className="flex shrink-0 flex-wrap items-start border-b border-line">
            {element && doc && result && value && 'assetId' in value && (
              <div className="max-h-56 min-w-0 flex-1 basis-80 overflow-auto px-4 py-2 has-[details[open]]:basis-full">
                {rejected || creativeReviewTarget(element, result.port)?.resultId === result.id ? (
                  <CreativeReviewForm
                    doc={doc}
                    node={element}
                    stale={stale}
                    port={result.port}
                    rejectedResultId={rejected?.target.resultId}
                    isCurrent={() => isCurrentReview({ engine, canvasId, viewer })}
                  />
                ) : (
                  <p className="text-xs text-ink-subtle">
                    正在预览其他候选；采用此候选后可记录创作验收。
                  </p>
                )}
              </div>
            )}
            {engine && element && result && (
              <CandidateInputEvidence
                engine={engine}
                canvasId={canvasId}
                viewer={viewer}
                result={result}
                catalog={catalog}
              />
            )}
          </div>
        )}
        <div
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/90 p-4"
          onWheel={(e) => {
            if (kind === 'image')
              setZoom((z) => Math.min(8, Math.max(0.25, z * (e.deltaY < 0 ? 1.1 : 1 / 1.1))))
          }}
        >
          {kind === 'image' && assetId ? (
            <>
              <div
                className={`relative flex h-full w-full items-center justify-center ${otherId && comparison === 'side' ? 'gap-3' : ''}`}
                style={{
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                  touchAction: 'none',
                  cursor: dragging ? 'grabbing' : 'grab',
                }}
                onPointerDown={(e) => {
                  if (e.button !== 0 || drag.current) return
                  e.preventDefault()
                  e.currentTarget.setPointerCapture(e.pointerId)
                  drag.current = {
                    pointerId: e.pointerId,
                    target: e.currentTarget,
                    x: e.clientX,
                    y: e.clientY,
                    px: pan.x,
                    py: pan.y,
                  }
                  setDragging(true)
                }}
                onPointerMove={(e) => {
                  const active = drag.current
                  if (active?.pointerId === e.pointerId)
                    setPan({
                      x: active.px + e.clientX - active.x,
                      y: active.py + e.clientY - active.y,
                    })
                }}
                onPointerUp={(e) => {
                  if (drag.current?.pointerId === e.pointerId) stopDrag()
                }}
                onPointerCancel={(e) => {
                  if (drag.current?.pointerId === e.pointerId) stopDrag()
                }}
                onLostPointerCapture={(e) => {
                  if (drag.current?.pointerId === e.pointerId) stopDrag()
                }}
              >
                <img
                  key={`${imageKey}:${imageLoads[imageKey]?.attempt ?? 0}`}
                  src={originalUrl(assetId)}
                  alt={otherId ? '候选 A' : name}
                  draggable={false}
                  {...imageEvents(imageKey)}
                  style={{ visibility: imageLoads[imageKey]?.failed ? 'hidden' : undefined }}
                  className={`min-w-0 object-contain ${
                    !otherId
                      ? 'max-h-full max-w-full'
                      : comparison === 'side'
                        ? 'max-h-full w-1/2'
                        : // 滑杆对比两张图必须按同一个框缩放，否则尺寸不同时对不齐
                          'absolute inset-0 h-full w-full'
                  }`}
                />
                {otherId && (
                  <img
                    key={`${otherImageKey}:${imageLoads[otherImageKey]?.attempt ?? 0}`}
                    src={originalUrl(otherId)}
                    alt="候选 B"
                    draggable={false}
                    {...imageEvents(otherImageKey)}
                    className={
                      comparison === 'side'
                        ? 'max-h-full w-1/2 min-w-0 object-contain'
                        : 'absolute inset-0 h-full w-full object-contain'
                    }
                    style={{
                      visibility: imageLoads[otherImageKey]?.failed ? 'hidden' : undefined,
                      clipPath:
                        comparison === 'slider' ? `inset(0 ${100 - split}% 0 0)` : undefined,
                    }}
                  />
                )}
              </div>
              <div className="absolute top-4 right-4 z-10 flex flex-col gap-2">
                {[...imageLabels].map(
                  ([id, label]) =>
                    imageLoads[id]?.failed && (
                      <div
                        key={id}
                        className="flex items-center gap-3 rounded-lg bg-float p-3 text-sm text-ink shadow-lg"
                      >
                        <p role="alert">{label}加载失败</p>
                        <Button
                          variant="secondary"
                          aria-label={`重新加载${label}`}
                          onClick={() => {
                            focusControls()
                            setImageLoads((old) => ({
                              ...old,
                              [id]: { attempt: (old[id]?.attempt ?? 0) + 1, failed: false },
                            }))
                          }}
                        >
                          <Icon name="retry" />
                          重试
                        </Button>
                      </div>
                    ),
                )}
              </div>
              {otherId &&
                result &&
                other &&
                // 滑杆模式左侧露出的是 B，标签跟着画面走
                (comparison === 'slider' ? [other, result] : [result, other]).map((r, i) => (
                  <span
                    key={r.id}
                    className={`ui-badge pointer-events-none absolute top-4 z-10 ${i ? 'right-4' : 'left-4'}`}
                  >
                    {label(r)}
                  </span>
                ))}
              {otherId && comparison === 'slider' && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-y-4 w-px bg-white/80"
                  style={{ left: `calc(16px + (100% - 32px) * ${split / 100})` }}
                />
              )}
              {otherId && comparison === 'slider' && (
                <Slider
                  aria-label="图片对比滑杆"
                  min={0}
                  max={100}
                  value={split}
                  onValueChange={setSplit}
                  className="absolute right-8 bottom-5 left-8 data-[orientation=horizontal]:w-auto"
                />
              )}
            </>
          ) : (kind === 'video' || kind === 'audio') && assetId ? (
            <ReviewMedia
              key={`${kind}:${originalUrl(assetId)}`}
              assetId={assetId}
              src={originalUrl(assetId)}
              local={!!localAssets?.has(assetId)}
              kind={kind}
              name={name}
              onRetry={focusControls}
            />
          ) : value ? (
            <div
              data-review-text=""
              role="textbox"
              aria-readonly="true"
              aria-multiline="true"
              aria-label="候选正文"
              tabIndex={0}
              className="ui-scrollbar max-h-full w-full overflow-auto whitespace-pre-wrap break-words p-6 font-mono text-sm text-white outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
              onKeyDown={(e) => {
                if (composingKey(e.nativeEvent)) return
                if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
                  e.preventDefault()
                  e.stopPropagation()
                  const selection = window.getSelection()
                  const range = document.createRange()
                  range.selectNodeContents(e.currentTarget)
                  selection?.removeAllRanges()
                  selection?.addRange(range)
                }
              }}
            >
              {value.type === 'text'
                ? value.text
                : value.type === 'json'
                  ? JSON.stringify(value.value, null, 2)
                  : '素材不可用'}
            </div>
          ) : (
            <p className="text-white">候选已移除或素材不可用</p>
          )}
        </div>
        {kind === 'image' && (
          <div className="flex shrink-0 flex-wrap items-center gap-related border-t border-line px-4 py-2 text-xs">
            <Button
              aria-label="缩小图片"
              variant="quiet"
              iconOnly
              onClick={() => setZoom((z) => Math.max(0.25, z / 1.25))}
            >
              <Icon name="zoomOut" />
            </Button>
            <Button
              aria-label="重置图片视图"
              title="重置缩放和位置"
              variant="quiet"
              className="tabular-nums"
              onClick={() => {
                stopDrag()
                setZoom(1)
                setPan({ x: 0, y: 0 })
              }}
            >
              {Math.round(zoom * 100)}%
            </Button>
            <Button
              aria-label="放大图片"
              variant="quiet"
              iconOnly
              onClick={() => setZoom((z) => Math.min(8, z * 1.25))}
            >
              <Icon name="zoomIn" />
            </Button>
            {candidates.some((r) => r.value.type === 'image' && r.id !== selected) && (
              <>
                <Select
                  aria-label="对比候选"
                  className="ui-input"
                  value={compare}
                  options={[
                    { value: '', label: '不对比' },
                    ...candidates
                      .filter((r) => r.value.type === 'image' && r.id !== selected)
                      .map((r) => ({ value: r.id, label: label(r) })),
                  ]}
                  onChange={(value) => {
                    setCompare(value)
                    setComparisonNotice(null)
                  }}
                />
                {otherId && (
                  <Select
                    aria-label="对比方式"
                    className="ui-input"
                    value={comparison}
                    options={[
                      { value: 'side', label: '并排' },
                      { value: 'slider', label: '滑杆' },
                    ]}
                    onChange={(value) => setComparison(value as 'side' | 'slider')}
                  />
                )}
              </>
            )}
            <span className="ml-auto text-ink-subtle max-compact:hidden">
              滚轮缩放，拖动查看
              {candidates.length > 1
                ? '；左右键浏览，Enter 采用'
                : candidates.length === 1
                  ? '；Enter 采用'
                  : null}
            </span>
            {comparisonNotice && <span role="status">{comparisonNotice}</span>}
          </div>
        )}
      </div>
    </Modal>
  )
}

function ReviewMedia({
  assetId,
  src,
  local,
  kind,
  name,
  onRetry,
}: {
  assetId: string
  src: string
  local: boolean
  kind: 'video' | 'audio'
  name: string
  onRetry(): void
}) {
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [waveformFailed, setWaveformFailed] = useState(false)
  const ref = useRef<HTMLMediaElement | null>(null)
  const current = useRef(attempt)
  current.current = attempt
  const closing = useOverlayClosing()
  useLayoutEffect(() => {
    const media = ref.current
    // 必须在原生控件从 DOM 移除前暂停并释放，避免关闭时仍持有媒体焦点。
    // StrictMode 会保留 DOM 并重放 effect，清理后需要恢复来源。
    if (closing) media?.pause()
    else if (media && !media.getAttribute('src')) media.src = src
    return () => {
      media?.pause()
      media?.removeAttribute('src')
      media?.load()
    }
  }, [src, attempt, failed, closing])
  if (failed)
    return (
      <div className="flex flex-col items-center gap-3 text-white">
        <p role="alert">{kind === 'video' ? '视频加载失败' : '音频加载失败'}</p>
        <Button
          variant="secondary"
          aria-label="重新加载媒体"
          onClick={() => {
            onRetry()
            setAttempt((value) => value + 1)
            setFailed(false)
          }}
        >
          <Icon name="retry" />
          重新加载
        </Button>
      </div>
    )
  const props = {
    'aria-label': `${name} ${kind === 'audio' ? '音频' : '视频'}播放器`,
    ref: (media: HTMLMediaElement | null) => {
      ref.current = media
    },
    src,
    controls: true,
    autoPlay: !closing,
    className: 'max-h-full max-w-full',
    onError: () => {
      if (current.current === attempt) setFailed(true)
    },
  }
  // oxlint-disable jsx-a11y/media-has-caption -- 生成素材不一定带字幕轨
  return kind === 'video' ? (
    <video
      key={attempt}
      {...props}
      // 审片里不允许原生全屏：全屏后从系统入口退出会让浮层残留并挡住生成历史。
      // 不用 controlsList="nofullscreen"，它会让 Chromium 连单击画面播放 / 暂停一起关掉；
      // 改为拦下连击里第二次及以后的点击（Chromium 靠它判定双击全屏），并隐藏控件条上的全屏按钮。
      // 视频窄于约 200px 时 Chromium 会把全屏挪进溢出菜单，最小宽度保证它一直留在被隐藏的按钮上。
      onClick={(e) => {
        if (e.detail > 1) e.preventDefault()
      }}
      className="max-h-full w-full min-w-80 object-contain [&::-webkit-media-controls-fullscreen-button]:hidden"
      poster={local ? undefined : assetUrls.variant(assetId, 'poster')}
    />
  ) : (
    <div className="flex w-full max-w-3xl flex-col items-center gap-6 px-8">
      {!local && !waveformFailed && (
        <img
          src={assetUrls.variant(assetId, 'waveform')}
          alt=""
          className="max-h-48 w-full object-contain opacity-80"
          onError={() => setWaveformFailed(true)}
        />
      )}
      <audio key={attempt} {...props} className="w-full max-w-xl" />
    </div>
  )
  // oxlint-enable jsx-a11y/media-has-caption
}
