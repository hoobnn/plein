import { composingKey } from '@plein/canvas-core/keyboard'
import type { Cue } from '@plein/nodes'
import { type ComposeTransition, overlapping } from '@plein/plugin-sdk'
import {
  Children,
  useCallback,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { Button } from '../../ui/Button'
import { Icon, type IconName } from '../../ui/icons'
import { MOD } from '../../ui/keys'
import { assetUrls } from '../../api/client'
import { useOverlayClosing } from '../../ui/motion'
import { Slider } from '../../ui/Slider'
import { Filmstrip, Waveform } from './media'
import { clock, type Playhead } from './playhead'

/** 时间线上的一段镜头和挂在它上面的声音、字幕（时间都是成片里的秒） */
export interface TrackItem {
  key: string
  index: number
  name: string
  /** 还没生成时为空 */
  assetId: string
  kind?: 'image' | 'video'
  pending: boolean
  /** 本镜头及前序镜头的排布时长是否已经确定。 */
  timingReady: boolean
  start: number
  length: number
  /** 素材入点、出点和总时长 */
  in: number
  out?: number
  full?: number
  /** 画面宽高比，胶片条每格的宽度按它算 */
  aspect: number
  /** 播放速度：时间线上的 1 秒 = 素材里的 speed 秒 */
  speed: number
  /** 从上一段切进来的转场 */
  transition?: ComposeTransition
  lines: Array<{ assetId: string; start: number; duration: number; caption?: string }>
  sfx?: { assetId: string; start: number; length: number }
  cues: Cue[]
}

export interface TrimPatch {
  in?: number
  out?: number
}

/** 轨道头宽度，和 .seq-label 一致 */
const LABEL = 88
const PAD = 24
/** 修剪后至少留这么长 */
const MIN_LEN = 0.2
/** 刻度间隔候选（秒）：取让相邻刻度至少隔 72px 的最小一档 */
const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800]
const ZOOM_MAX = 40
/** 长时间线放大后仍能查看秒内细节。 */
const DETAIL_PPS = 160

const round2 = (n: number) => Math.round(n * 100) / 100

/** 统一处理时间线手势的指针归属、取消和浮层退场清理。 */
function usePointerGesture() {
  const cancelGesture = useRef<(() => void) | null>(null)
  const closing = useOverlayClosing()
  useLayoutEffect(() => {
    if (closing) cancelGesture.current?.()
    return () => cancelGesture.current?.()
  }, [closing])

  const trackPointer = (
    pointerId: number,
    onMove: (event: PointerEvent) => void,
    onEnd?: () => void,
    onCancel?: () => void,
    guard?: { current(): boolean; invalid(): void; scrollTarget?: HTMLElement | null },
  ) => {
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return
      if (guard && !guard.current()) {
        finish(false)
        guard.invalid()
        return
      }
      onMove(event)
    }
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', blur)
      guard?.scrollTarget?.removeEventListener('scroll', scroll)
      cancelGesture.current = null
      if (commit) onEnd?.()
      else onCancel?.()
    }
    const up = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return
      if (guard && !guard.current()) {
        finish(false)
        guard.invalid()
        return
      }
      finish(true)
    }
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === pointerId) finish(false)
    }
    const blur = () => finish(false)
    const scroll = () => {
      if (guard && !guard.current()) {
        finish(false)
        guard.invalid()
      }
    }
    guard?.scrollTarget?.addEventListener('scroll', scroll)
    cancelGesture.current = blur
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', blur)
  }

  const cancel = useCallback(() => {
    const current = cancelGesture.current
    if (!current) return false
    current()
    return true
  }, [])
  return { closing, cancel, trackPointer }
}

const TRANSITION_LABELS: Record<ComposeTransition['type'], string> = {
  fade: '淡入淡出',
  dissolve: '叠化',
  wipe: '划像',
  slide: '推移',
  flash: '闪白',
}

/**
 * 多轨时间线：画面（胶片条）、对白、音效（波形）、配乐、字幕五条轨。
 * 拖动画面块换顺序，拖两边修剪入出点；点刻度尺或拖播放头定位；⌘/Ctrl + 滚轮缩放。
 */
export function Timeline({
  readOnly = false,
  actions,
  cutActions,
  interactionKey,
  readInteractionKey,
  items,
  overlays = [],
  selectedOverlay,
  onSelectOverlay,
  total,
  music,
  playhead,
  selected,
  onSelect,
  onSelectCue,
  onMove,
  onTrim,
  onBeforeInteract,
}: {
  readOnly?: boolean
  /** 工具条左侧：撤销重做 */
  actions?: ReactNode
  /** 接在后面的剪辑按钮 */
  cutActions?: ReactNode
  interactionKey: string
  readInteractionKey(): string
  items: TrackItem[]
  overlays?: Array<{ id: string; name: string; start: number; duration: number }>
  selectedOverlay?: string
  onSelectOverlay?(id: string): void
  total: number
  /** 配乐和它的音量包络（对白时压低的地方画成凹下去） */
  music?: { assetId: string; volume: number; duck: Array<[number, number]> }
  playhead: Playhead
  selected?: string
  onSelect(key: string | undefined): void
  /** 点了某一句字幕；没有字幕轨时没有编号 */
  onSelectCue?(key: string, cue: string | undefined): void
  onMove(from: number, to: number): void
  /** 拖动中 done = false（只预览），松手时 done = true（写入） */
  onTrim(key: string, patch: TrimPatch, done: boolean): void
  onBeforeInteract?(): void
}) {
  const timeline = useRef<HTMLElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState(0)
  const preserveViewport = useRef(false)
  const [requestedZoom, setZoom] = useState(1)
  // 原生 wheel 与 pointerup 可在同一帧发生，不能等 React 提交后再更新交互身份。
  const requestedZoomRef = useRef(requestedZoom)
  requestedZoomRef.current = requestedZoom
  const [gestureNotice, setGestureNotice] = useState<string | null>(null)
  const { closing, cancel: cancelScrub, trackPointer: trackScrub } = usePointerGesture()

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const ro = new ResizeObserver(() => setViewport(el.clientWidth))
    ro.observe(el)
    setViewport(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  // 样片用分镜图排节奏：不能拖边修剪，也没有配乐
  const stills = items.some((item) => item.kind === 'image')
  // 缩放 1 = 整条刚好铺满
  const fit = Math.max(1, viewport - LABEL - PAD * 2) / Math.max(total, 1)
  const zoomMax = Math.max(ZOOM_MAX, DETAIL_PPS / fit)
  const zoom = Math.min(requestedZoom, zoomMax)
  const pps = fit * zoom
  const width = LABEL + PAD * 2 + Math.max(total, 1) * pps
  const x = (t: number) => PAD + t * pps
  const minStep = 72 / pps
  const step = STEPS.find((s) => s >= minStep) ?? Math.ceil(minStep / 3600) * 3600

  // 播放头直接改 DOM；播放和主动定位时按边界跟随，避免点选刻度后整屏跳动。
  const ppsRef = useRef(pps)
  ppsRef.current = pps
  useEffect(() => {
    const update = (reveal = false) => {
      const el = head.current
      const sc = scroller.current
      if (!el || !sc) return
      const px = LABEL + PAD + playhead.t * ppsRef.current
      el.style.transform = `translateX(${px}px)`
      if (!preserveViewport.current && (playhead.playing || reveal)) {
        const right = sc.scrollLeft + sc.clientWidth
        if (px > right - 48) sc.scrollLeft = Math.max(0, px - sc.clientWidth + 48)
        else if (px < sc.scrollLeft + LABEL) sc.scrollLeft = Math.max(0, px - LABEL - 48)
      }
    }
    update()
    const off = playhead.subscribe(update)
    const offTransport = playhead.onTransport(() => update(true))
    return () => {
      off()
      offTransport()
    }
  }, [playhead, pps])

  /** 以屏幕横坐标 clientX 处为中心缩放，鼠标下的时刻不动 */
  const zoomAt = (next: number, clientX?: number) => {
    const sc = scroller.current
    const z = Math.min(zoomMax, Math.max(1, next))
    if (z === requestedZoomRef.current) return
    requestedZoomRef.current = z
    if (!sc) return setZoom(z)
    const rect = sc.getBoundingClientRect()
    const cx = (clientX ?? rect.left + LABEL + (rect.width - LABEL) / 2) - rect.left
    const t = (sc.scrollLeft + cx - LABEL - PAD) / pps
    setZoom(z)
    requestAnimationFrame(() => {
      sc.scrollLeft = Math.max(0, LABEL + PAD + t * fit * z - cx)
    })
  }

  /** 缩放按钮到达边界会禁用，将键盘焦点交回仍可定位的时间线。 */
  const zoomButton = (next: number) => {
    const z = Math.min(zoomMax, Math.max(1, next))
    if (z === 1 || z === zoomMax) timeline.current?.focus({ preventScroll: true })
    zoomAt(z)
  }

  // ⌘/Ctrl + 滚轮（触控板捏合也是这个）缩放；要 passive: false 才能拦下页面缩放
  const zoomRef = useRef(zoomAt)
  zoomRef.current = zoomAt
  const zRef = useRef(zoom)
  zRef.current = zoom
  useEffect(() => {
    const sc = scroller.current
    if (!sc) return
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomRef.current(zRef.current * Math.exp(-e.deltaY * 0.01), e.clientX)
    }
    sc.addEventListener('wheel', wheel, { passive: false })
    return () => sc.removeEventListener('wheel', wheel)
  }, [])

  /** 刻度尺和播放头：按下就定位，拖动跟着走 */
  const scrub = (e: ReactPointerEvent) => {
    const sc = scroller.current
    if (!sc || e.button !== 0 || closing) return
    cancelScrub()
    e.preventDefault()
    // 防止刻度的 preventDefault 把焦点留在原先的滑杆或数字输入框。
    timeline.current?.focus({ preventScroll: true })
    playhead.pause()
    const at = (clientX: number) =>
      (clientX - sc.getBoundingClientRect().left + sc.scrollLeft - LABEL - PAD) / ppsRef.current
    playhead.seek(at(e.clientX))
    const move = (ev: PointerEvent) => playhead.seek(at(ev.clientX))
    trackScrub(e.pointerId, move)
  }

  // 修剪预览只更新画面与播放头；自动跟随不能移动正在操作的手柄。
  const previewSeek = (t: number) => {
    preserveViewport.current = true
    try {
      playhead.pause()
      playhead.seek(t)
    } finally {
      preserveViewport.current = false
    }
  }

  return (
    <section
      ref={timeline}
      tabIndex={-1}
      className="seq-timeline"
      aria-label="时间线"
      onPointerDownCapture={onBeforeInteract}
    >
      {gestureNotice && (
        <p role="status" aria-label="时间线操作已取消" className="ui-help shrink-0 px-3 py-2">
          {gestureNotice}
        </p>
      )}
      {items.some((item) => !item.timingReady) && (
        <p role="status" aria-label="镜头定位暂不可用" className="ui-help shrink-0 px-3 py-2">
          部分镜头的时长尚未读取，暂时不能定位、换顺序或拖边修剪。
        </p>
      )}
      <div className="seq-toolbar">
        {actions}
        {actions && cutActions && <span aria-hidden="true" className="ui-bar-sep" />}
        {cutActions}
        <span className="seq-toolbar-hint">
          {readOnly
            ? `点击镜头定位，${MOD} + 滚轮缩放`
            : stills
              ? `拖动镜头换顺序，${MOD} + 滚轮缩放`
              : `拖动镜头换顺序，拖两边修剪，${MOD} + 滚轮缩放`}
        </span>
        <span className="ml-auto flex items-center gap-1">
          <Button
            variant="quiet"
            size="sm"
            iconOnly
            aria-label="缩小"
            disabled={zoom <= 1}
            onClick={() => zoomButton(zoom / 1.5)}
          >
            <Icon name="zoomOut" size={14} />
          </Button>
          <Slider
            aria-label="缩放"
            className="seq-zoom"
            min={0}
            max={Math.log(zoomMax)}
            step={0.01}
            value={Math.log(zoom)}
            onValueChange={(value) => zoomAt(Math.exp(value))}
          />
          <Button
            variant="quiet"
            size="sm"
            iconOnly
            aria-label="放大"
            disabled={zoom >= zoomMax}
            onClick={() => zoomButton(zoom * 1.5)}
          >
            <Icon name="zoomIn" size={14} />
          </Button>
          <Button
            variant="quiet"
            size="sm"
            iconOnly
            aria-label="铺满"
            title="整条铺满"
            disabled={zoom === 1}
            onClick={() => zoomButton(1)}
          >
            <Icon name="fit" size={14} />
          </Button>
        </span>
      </div>

      <div ref={scroller} className="seq-scroll ui-scrollbar">
        <div className="seq-content" style={{ width }}>
          <div className="seq-row seq-ruler-row">
            <div className="seq-label" />
            <div
              className="seq-ruler"
              style={
                { '--minor': `${(step * pps) / 5}px`, '--pad': `${PAD}px` } as React.CSSProperties
              }
              onPointerDown={scrub}
            >
              <RulerTicks
                scroller={scroller}
                viewport={viewport}
                pps={pps}
                step={step}
                total={total}
              />
            </div>
          </div>

          <ClipTrack
            readOnly={readOnly}
            // 不包含 pps／total：自身修剪草稿也会改变它们，不应取消有效修剪。
            interactionKey={JSON.stringify([interactionKey, viewport, requestedZoom])}
            readInteractionKey={() =>
              JSON.stringify([
                readInteractionKey(),
                scroller.current?.clientWidth ?? 0,
                requestedZoomRef.current,
              ])
            }
            onGestureNotice={setGestureNotice}
            items={items}
            pps={pps}
            x={x}
            selected={selected}
            playhead={playhead}
            onSelect={onSelect}
            onMove={onMove}
            onTrim={onTrim}
            onFocusTimeline={() => timeline.current?.focus({ preventScroll: true })}
            onPreviewSeek={previewSeek}
            readScroller={() => scroller.current}
          />

          <Track label="对白" icon="mic" kind="dialogue" empty="没有配音">
            {items.flatMap((it) =>
              it.lines.map((l) => (
                <button
                  key={`${it.key}:${l.assetId}:${l.start}`}
                  type="button"
                  className="seq-block seq-block-audio"
                  data-selected={selected === it.key || undefined}
                  style={{ left: x(l.start), width: l.duration * pps }}
                  title={l.caption}
                  onClick={() => onSelect(it.key)}
                >
                  <Waveform assetId={l.assetId} from={0} to={l.duration} width={l.duration * pps} />
                  {l.caption && <span className="seq-block-label">{l.caption}</span>}
                </button>
              )),
            )}
          </Track>

          {items.some((it) => it.sfx) && (
            <Track label="音效" icon="sound" kind="sfx" empty="没有音效">
              {items.flatMap((it) =>
                it.sfx
                  ? [
                      <button
                        key={it.key}
                        type="button"
                        className="seq-block seq-block-audio"
                        data-selected={selected === it.key || undefined}
                        style={{ left: x(it.sfx.start), width: it.sfx.length * pps }}
                        onClick={() => onSelect(it.key)}
                      >
                        <Waveform
                          assetId={it.sfx.assetId}
                          from={0}
                          to={it.sfx.length}
                          width={it.sfx.length * pps}
                        />
                      </button>,
                    ]
                  : [],
              )}
            </Track>
          )}

          {!stills && (
            <Track label="配乐" icon="music" kind="music" empty="没有配乐，可在成片页添加">
              {music && total > 0 && (
                <div
                  className="seq-block seq-block-music"
                  style={{
                    left: x(0),
                    width: total * pps,
                    opacity: 0.4 + 0.6 * Math.min(1, music.volume),
                  }}
                >
                  <Waveform assetId={music.assetId} from={0} to={total} width={total * pps} loop />
                  {music.duck.length > 0 && (
                    // 音量线：对白处压低（和导出的包络同一份）
                    <svg
                      className="seq-envelope"
                      viewBox={`0 0 ${total} 1`}
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <polyline
                        points={[[0, 1] as const, ...music.duck, [total, 1] as const]
                          .map(([t, v]) => `${t},${1 - v * 0.8}`)
                          .join(' ')}
                      />
                    </svg>
                  )}
                  {/* 结尾 2 秒淡出 */}
                  <span className="seq-fade-out" style={{ width: Math.min(total, 2) * pps }} />
                </div>
              )}
            </Track>
          )}

          {overlays.length > 0 &&
            overlays.map((overlay, index) => (
              <Track
                key={overlay.id}
                label={`叠加 ${index + 1}`}
                icon="layers"
                kind="overlay"
                empty="没有叠加图层"
              >
                <button
                  type="button"
                  className="seq-block seq-block-text"
                  aria-label={`叠加图层 ${index + 1} ${overlay.name}`}
                  data-selected={selectedOverlay === overlay.id || undefined}
                  style={{ left: x(overlay.start), width: Math.max(2, overlay.duration * pps) }}
                  onClick={() => {
                    onSelectOverlay?.(overlay.id)
                    playhead.seek(overlay.start)
                  }}
                >
                  <span className="seq-block-label">{overlay.name}</span>
                </button>
              </Track>
            ))}

          <Track label="字幕" icon="captions" kind="text" empty="没有字幕">
            {items.flatMap((it) =>
              it.cues.map((q) => (
                <button
                  key={`${it.key}:${q.id ?? q.start}`}
                  type="button"
                  className="seq-block seq-block-text"
                  data-selected={selected === it.key || undefined}
                  style={{ left: x(q.start), width: Math.max(2, (q.end - q.start) * pps) }}
                  title={q.text}
                  onClick={() => {
                    onSelect(it.key)
                    playhead.seek(q.start)
                    onSelectCue?.(it.key, q.id)
                  }}
                >
                  <span className="seq-block-label">{q.text}</span>
                </button>
              )),
            )}
          </Track>

          <div ref={head} className="seq-playhead" aria-hidden="true">
            <span className="seq-playhead-grip" onPointerDown={scrub} />
          </div>
        </div>
      </div>
    </section>
  )
}

/** 一次只排当前及相邻屏的标签，长片放大到秒内也无需创建整片的刻度。 */
function RulerTicks({
  scroller,
  viewport,
  pps,
  step,
  total,
}: {
  scroller: RefObject<HTMLDivElement | null>
  viewport: number
  pps: number
  step: number
  total: number
}) {
  const perPage = Math.max(1, Math.ceil(viewport / (step * pps)))
  const pageWidth = perPage * step * pps
  const [page, setPage] = useState(0)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const update = () => setPage(Math.max(0, Math.floor(el.scrollLeft / pageWidth)))
    update()
    el.addEventListener('scroll', update, { passive: true })
    return () => el.removeEventListener('scroll', update)
  }, [scroller, pageWidth])
  const end = Math.min(Math.floor((Math.max(total, 1) + 1e-6) / step), (page + 2) * perPage)
  const ticks = []
  for (let index = Math.max(0, (page - 1) * perPage); index <= end; index++) {
    const time = index * step
    ticks.push(
      <span key={index} className="seq-tick" style={{ left: PAD + time * pps }}>
        {clock(time).replace(/\.0$/, '')}
      </span>,
    )
  }
  return ticks
}

function Track({
  label,
  icon,
  kind,
  empty,
  children,
}: {
  label: string
  icon: 'mic' | 'sound' | 'music' | 'captions' | 'layers'
  /** 轨道的颜色：.seq-row[data-track] 里给 --track */
  kind: 'dialogue' | 'sfx' | 'music' | 'text' | 'overlay'
  /** 轨道上什么都没有时的提示 */
  empty: string
  children: React.ReactNode
}) {
  const blank = Children.toArray(children).length === 0
  return (
    <div className="seq-row" data-track={kind}>
      <TrackLabel icon={icon} label={label} />
      <div className="seq-lane">
        {blank ? <span className="seq-lane-empty">{empty}</span> : children}
      </div>
    </div>
  )
}

function TrackLabel({ icon, label }: { icon: IconName; label: string }) {
  return (
    <div className="seq-label">
      <span className="seq-label-icon">
        <Icon name={icon} size={12} />
      </span>
      {label}
    </div>
  )
}

interface Drag {
  index: number
  dx: number
  /** 落下后要插到的位置 */
  target: number
}

/**
 * 画面轨：拖块换顺序（其余块让位），拖两边修剪。
 * 落下时块从松手处滑到新位置（FLIP），不是瞬移。
 */
function ClipTrack({
  readOnly,
  interactionKey,
  readInteractionKey,
  onGestureNotice,
  items,
  pps,
  x,
  selected,
  playhead,
  onSelect,
  onMove,
  onTrim,
  onFocusTimeline,
  onPreviewSeek,
  readScroller,
}: {
  readOnly: boolean
  interactionKey: string
  readInteractionKey(): string
  onGestureNotice(message: string | null): void
  items: TrackItem[]
  pps: number
  x(t: number): number
  selected?: string
  playhead: Playhead
  onSelect(key: string | undefined): void
  onMove(from: number, to: number): void
  onTrim(key: string, patch: TrimPatch, done: boolean): void
  onFocusTimeline(): void
  onPreviewSeek(t: number): void
  readScroller(): HTMLElement | null
}) {
  const descriptionId = useId()
  const [drag, setDrag] = useState<Drag | null>(null)
  /** 落下后的位移补偿：先停在松手处，下一帧滑回 0 */
  const [settle, setSettle] = useState<{ key: string; dx: number; animate: boolean } | null>(null)
  const [trimming, setTrimming] = useState<string | null>(null)
  // 取消后立即清除旧位移；下次操作再恢复动画，避免新布局被旧动画遮挡。
  const [cancelled, setCancelled] = useState(false)
  const { closing, cancel: cancelGesture, trackPointer } = usePointerGesture()

  const isCurrent = () => {
    try {
      return readInteractionKey() === interactionKey
    } catch {
      return false
    }
  }
  const invalid = () =>
    onGestureNotice('剪辑内容或视图已更新，已取消本次拖动；请按当前内容重新操作。')
  useLayoutEffect(() => {
    if (cancelGesture())
      onGestureNotice('剪辑内容或视图已更新，已取消本次拖动；请按当前内容重新操作。')
  }, [interactionKey, readOnly, cancelGesture, onGestureNotice])

  useLayoutEffect(() => {
    if (!settle || settle.animate) return
    const raf = requestAnimationFrame(() => setSettle({ ...settle, dx: 0, animate: true }))
    return () => cancelAnimationFrame(raf)
  }, [settle])

  const activate = (item: TrackItem) => {
    if (closing) return
    if (!isCurrent()) {
      invalid()
      return
    }
    onSelect(item.key)
    if (!item.timingReady) return
    setCancelled(false)
    onGestureNotice(null)
    playhead.pause()
    playhead.seek(item.start)
  }

  // 只在手势存活时观察滚动；播放中的自动跟随仍直接更新 DOM。
  const scrollGuard = () => {
    const scrollTarget = readScroller()
    const left = scrollTarget?.scrollLeft
    return {
      current: () => isCurrent() && scrollTarget?.scrollLeft === left,
      invalid,
      scrollTarget,
    }
  }

  const startDrag = (e: ReactPointerEvent, index: number) => {
    if (e.button !== 0 || closing || !isCurrent()) return
    cancelGesture()
    setCancelled(false)
    onGestureNotice(null)
    const item = items[index]!
    onSelect(item.key)
    if (!item.timingReady) return
    if (readOnly) {
      activate(item)
      return
    }
    const x0 = e.clientX
    let moved = false
    let current: Drag = { index, dx: 0, target: index }
    const center = (it: TrackItem) => x(it.start) + (it.length * pps) / 2
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0
      if (!moved && Math.abs(dx) < 4) return
      if (!moved) {
        onFocusTimeline()
        onPreviewSeek(playhead.t)
      }
      moved = true
      const mine = center(item) + dx
      let target = items.filter((it, i) => i !== index && center(it) < mine).length
      target = Math.min(items.length - 1, Math.max(0, target))
      current = { index, dx, target }
      setDrag(current)
    }
    const up = () => {
      setDrag(null)
      if (!moved) {
        activate(item)
        return
      }
      if (current.target !== index) {
        // 新位置的起点：按新顺序把前面各段的长度加起来（重叠转场的重叠部分按原样估计）
        const order = items.filter((_, i) => i !== index)
        order.splice(current.target, 0, item)
        let start = 0
        for (const it of order) {
          if (it === item) break
          if (it.length > 0)
            start += it.length - (overlapping(it.transition) ? it.transition!.duration : 0)
        }
        start = Math.max(0, start)
        setSettle({ key: item.key, dx: x(item.start) + current.dx - x(start), animate: false })
        onMove(index, current.target)
      } else setSettle({ key: item.key, dx: current.dx, animate: false })
    }
    trackPointer(
      e.pointerId,
      move,
      up,
      () => {
        setCancelled(true)
        setDrag(null)
        setSettle(null)
      },
      scrollGuard(),
    )
  }

  const startTrim = (e: ReactPointerEvent, item: TrackItem, edge: 'in' | 'out') => {
    if (e.button !== 0 || item.pending || !item.timingReady || closing || readOnly || !isCurrent())
      return
    cancelGesture()
    setCancelled(false)
    onGestureNotice(null)
    e.stopPropagation()
    e.preventDefault()
    onFocusTimeline()
    onSelect(item.key)
    onPreviewSeek(playhead.t)
    setTrimming(item.key)
    const x0 = e.clientX
    const full = item.full ?? item.in + item.length
    const in0 = item.in
    const out0 = Math.min(item.out ?? full, full)
    // 短素材或手动设置过的短区间不能被固定的最短长度推到素材范围外。
    const minLength = Math.min(MIN_LEN, Math.max(0, out0 - in0))
    let patch: TrimPatch = {}
    const move = (ev: PointerEvent) => {
      // 拖动距离是成片时间，换算成素材时间
      const d = ((ev.clientX - x0) / pps) * item.speed
      if (edge === 'in') {
        const v = Math.max(0, Math.min(out0 - minLength, round2(in0 + d)))
        patch = { in: v }
        onPreviewSeek(item.start)
      } else {
        const v = Math.min(full, Math.max(in0 + minLength, round2(out0 + d)))
        // 拖回素材结尾就是“到结尾”
        patch = { out: v >= full - 0.01 ? undefined : v }
        onPreviewSeek(item.start + (v - in0) / item.speed - 0.04)
      }
      onTrim(item.key, patch, false)
    }
    const up = () => {
      setTrimming(null)
      if ('in' in patch || 'out' in patch) onTrim(item.key, patch, true)
    }
    trackPointer(
      e.pointerId,
      move,
      up,
      () => {
        setCancelled(true)
        setTrimming(null)
        onTrim(item.key, {}, false)
      },
      scrollGuard(),
    )
  }

  const w = drag ? (items[drag.index]?.length ?? 0) * pps : 0
  return (
    <div className="seq-row seq-row-clips" data-track="video">
      <TrackLabel icon="video" label="画面" />
      <div className="seq-lane">
        {items.map((it, i) => {
          let dx = 0
          let moving = false
          if (drag) {
            if (i === drag.index) {
              dx = drag.dx
              moving = true
            } else if (drag.index < drag.target && i > drag.index && i <= drag.target) dx = -w
            else if (drag.index > drag.target && i >= drag.target && i < drag.index) dx = w
          } else if (settle?.key === it.key) dx = settle.dx
          // 落下那一帧所有块都瞬间就位（让位的块新 left 正好等于原 left + 让位量），只有被拖的块滑过去
          const animate = !cancelled && !moving && !(settle && !settle.animate)
          const width = Math.max(it.length * pps, 2)
          return (
            <div
              key={it.key}
              role="button"
              tabIndex={0}
              aria-label={it.name}
              aria-describedby={`${descriptionId}-${i}`}
              aria-disabled={!it.timingReady || undefined}
              aria-pressed={selected === it.key}
              className="seq-clip"
              data-clip-instance={it.key}
              data-selected={selected === it.key || undefined}
              data-pending={it.pending || undefined}
              data-moving={moving || undefined}
              data-trimming={trimming === it.key || undefined}
              style={{
                left: x(it.start),
                width,
                transform: dx ? `translateX(${dx}px)` : undefined,
                transition: animate ? undefined : 'none',
                cursor: readOnly || !it.timingReady ? 'pointer' : undefined,
              }}
              title={
                it.timingReady
                  ? '定位到镜头开头（Enter / 空格）'
                  : '前序或本镜头时长未就绪，可先查看设置'
              }
              onPointerDown={(e) => startDrag(e, i)}
              onClick={(e) => {
                // 辅助技术和程序化激活没有指针序列；普通点击已在拖动结束时处理。
                if (e.detail === 0) activate(it)
              }}
              onKeyDown={(e) => {
                if (
                  (e.key !== 'Enter' && e.key !== ' ') ||
                  e.altKey ||
                  e.ctrlKey ||
                  e.metaKey ||
                  e.shiftKey ||
                  composingKey(e.nativeEvent) ||
                  closing
                )
                  return
                e.preventDefault()
                e.stopPropagation()
                if (!e.repeat) activate(it)
              }}
              // 键盘 Tab 到哪段就选中哪段；选中样式就是焦点样式
              onFocus={() => onSelect(it.key)}
            >
              <span id={`${descriptionId}-${i}`} className="sr-only">
                第 {i + 1} 个镜头，共 {items.length} 个。
                {it.timingReady
                  ? '回车或空格定位到镜头开头。'
                  : '前序或本镜头时长未就绪，暂不能定位或拖动。'}
              </span>
              {!it.pending && it.kind === 'image' && (
                <img
                  src={assetUrls.original(it.assetId)}
                  alt=""
                  className="h-full w-full object-cover"
                />
              )}
              {!it.pending && it.kind !== 'image' && (
                <Filmstrip
                  assetId={it.assetId}
                  duration={it.full}
                  aspect={it.aspect}
                  from={it.in}
                  to={it.in + it.length * it.speed}
                  width={width}
                  height={64}
                />
              )}
              <span className="seq-clip-name">
                {String(i + 1).padStart(2, '0')}{' '}
                {it.pending ? (it.kind === 'image' ? '缺少分镜图' : '尚未生成') : it.name}
              </span>
              {!it.pending && (
                <span className="seq-clip-len">
                  {it.timingReady
                    ? `${it.speed !== 1 ? `${it.speed}× · ` : ''}${it.length.toFixed(1)}s`
                    : '等待时长'}
                </span>
              )}
              {!readOnly && !it.pending && it.timingReady && it.kind !== 'image' && (
                <>
                  <span
                    className="seq-trim seq-trim-in"
                    title="拖动修剪入点"
                    onPointerDown={(e) => startTrim(e, it, 'in')}
                  />
                  <span
                    className="seq-trim seq-trim-out"
                    title="拖动修剪出点"
                    onPointerDown={(e) => startTrim(e, it, 'out')}
                  />
                </>
              )}
            </div>
          )
        })}
        {!drag &&
          items.map((it) => {
            const tr = it.transition
            if (!tr) return null
            // 重叠转场盖住重叠的那一截；经黑场骑在交界处
            const from = overlapping(tr) ? it.start : it.start - tr.duration / 2
            return (
              <button
                key={`tr-${it.key}`}
                type="button"
                className="seq-transition"
                data-selected={selected === it.key || undefined}
                aria-label={`${it.name} 的转场`}
                title={`${TRANSITION_LABELS[tr.type]} ${tr.duration} 秒`}
                style={{ left: x(from), width: Math.max(tr.duration * pps, 24) }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => onSelect(it.key)}
              >
                <span className="seq-transition-chip">
                  <Icon name="transition" size={12} />
                </span>
              </button>
            )
          })}
      </div>
    </div>
  )
}
