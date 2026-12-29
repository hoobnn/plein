import { useCatalog } from '../stores/catalog'
import { deriveNode } from '../canvas/presets'
import { SHOT_ANALYSIS_TYPE } from '@plein/nodes'
import { elementMedia } from '@plein/doc'
import type { Engine } from '@plein/canvas-core'
import type { Asset, MediaCapsInfo, MediaDeriveRequest, MediaOp } from '@plein/protocol'
import { useEffect, useId, useRef, useState } from 'react'
import {
  clampRange,
  validSpeed,
  cropRect,
  formatTimecode,
  mediaCaps,
  opLabel,
  opsFor,
  parseTimecode,
  batchMediaOps,
  mediaTargetsFor,
  SPEEDS,
} from '../canvas/media'
import { loadAssetMeta } from '../stores/assetMeta'
import { useCanvas } from '../stores/canvas'
import { Button, mediaButton } from '../ui/Button'
import { Input } from '../ui/Input'
import { Icon } from '../ui/icons'
import { Popover } from '../ui/Popover'
import { AnimatePresence } from '../ui/motion'
import { Select } from '../ui/Select'
import { audioSplitPlan } from './audioSegments'
import { useMediaDeriver } from './mediaRequests'
import { useCreationTools } from './media-tools/useCreationTools'
import type { MediaTarget } from '../canvas/media'
import { playheadOf } from '../canvas/continueShot'
import { CropArea } from './media-tools/CropArea'
import { AdvancedVideo, type AdvancedVideoOperation } from './media-tools/AdvancedVideo'
import { TranscriptionSplitPlan } from './media-tools/TranscriptionSplitPlan'
export type { MediaTarget } from '../canvas/media'

function num(value: string) {
  // Number('') 是 0：留空不能当成 0，否则裁剪会悄悄产出 1×1
  if (value.trim() === '') return Number.NaN
  const n = Number(value)
  return Number.isFinite(n) ? n : Number.NaN
}

function SplitPreview({
  duration,
  mode,
  value,
  count,
}: {
  duration?: number
  mode: string
  value: string
  count: number
}) {
  let plan: Array<{ start: number; end: number }> = []
  let errorMessage: string | undefined
  try {
    plan = audioSplitPlan(duration, mode, value, count)
  } catch (error) {
    errorMessage = (error as Error).message
  }
  return errorMessage ? (
    <p className="ui-help">{errorMessage}</p>
  ) : (
    <div aria-label="切分区间预览" className="ui-help">
      将生成 {plan.length} 段：
      {plan
        .map((range) => `${formatTimecode(range.start)} – ${formatTimecode(range.end)}`)
        .join('；')}
    </div>
  )
}

/**
 * 媒体加工工具条：裁剪 / 旋转 / 镜像 / 截取 / 变速 / 切分 / 音视频分离 / 抽帧。
 * 全部交给服务端的同一套接口（见 assets/derive.ts），前端只负责收参数和摆结果。
 */
export function MediaTools({
  engine,
  target,
  label = '媒体工具',
  variant = 'bar',
  ops,
}: {
  engine: Engine
  target: MediaTarget | MediaTarget[]
  label?: string
  variant?: 'bar' | 'inline'
  /** 多选时限制可批量操作的项目；默认按素材类型给全量 */
  ops?: ReturnType<typeof opsFor>
}) {
  const notify = useCanvas((s) => s.notify)
  const catalog = useCatalog((s) => s.catalog)
  const [open, setOpen] = useState(false)
  const [advanced, setAdvanced] = useState<AdvancedVideoOperation | null>(null)
  const [form, setFormState] = useState<string | null>(null)
  const [error, setError] = useState<{
    key: string
    message: string
    waitingFor?: 'duration' | 'imageSize'
  } | null>(null)
  const errorId = useId()
  const inputs = useRef(new Map<string, HTMLInputElement>())
  const setForm = (next: string | null) => {
    setError(null)
    setFormState(next)
  }
  const invalid = (key: string, message: string, waitingFor?: 'duration' | 'imageSize') => {
    setError({ key, message, waitingFor })
    inputs.current.get(key)?.focus()
  }
  const [loadedMeta, setMeta] = useState<{ assetId: string; asset: Asset } | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  // 编辑前直接用播放头的原始秒数，不把回显的时间码重新解析为请求时间。
  const [frameAt, setFrameAt] = useState(0)
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)

  const list = Array.isArray(target) ? target : [target]
  const first = list[0]!
  const locked = list.some((t) => engine.doc.get(t.elId)?.locked)
  const writable = !engine.doc.readOnly && !locked
  const { busy, run, cancel, trigger: btnRef } = useMediaDeriver(engine, list)
  const [caps, setCaps] = useState<MediaCapsInfo | null>(null)
  const [capsError, setCapsError] = useState(false)
  const creation = useCreationTools(engine, list, catalog, () => setOpen(false), caps)
  useEffect(() => {
    let alive = true
    mediaCaps()
      .then((c) => alive && setCaps(c))
      .catch(() => {
        if (alive) setCapsError(true)
      })
    return () => {
      alive = false
    }
  }, [])
  // 本机做不到的操作不显示（比如没装 ffmpeg 时的音视频加工）
  const applicable = (op: MediaOp) => mediaTargetsFor(list, op, caps)
  const actions = (ops ?? opsFor(first.kind, caps)).filter((op) => applicable(op).length > 0)
  const formTargets = form ? applicable(form as MediaOp) : list
  const metaAssetId = formTargets[0]?.assetId
  const meta = loadedMeta && loadedMeta.assetId === metaAssetId ? loadedMeta.asset : null
  useEffect(() => {
    setError((previous) =>
      (previous?.waitingFor === 'duration' && meta?.duration !== undefined) ||
      (previous?.waitingFor === 'imageSize' &&
        meta?.width !== undefined &&
        meta?.height !== undefined)
        ? null
        : previous,
    )
  }, [meta?.duration, meta?.width, meta?.height])
  const remaining = (size: number | undefined, offset: number) =>
    size !== undefined && Number.isSafeInteger(offset) && offset >= 0 && offset < size
      ? String(size - offset)
      : ''
  const cropWidth = remaining(meta?.width, num(values.left ?? '0'))
  const cropHeight = remaining(meta?.height, num(values.top ?? '0'))
  /** 预览框跟着数字走；数字还不合法时不画框 */
  const cropDraft = (() => {
    const rect = cropRect(
      {
        left: num(values.left ?? '0'),
        top: num(values.top ?? '0'),
        width: num(values.width?.trim() || cropWidth),
        height: num(values.height?.trim() || cropHeight),
      },
      { width: meta?.width, height: meta?.height },
    )
    return 'error' in rect ? null : rect
  })()
  const scopeText = (op: MediaOp) => {
    const targets = applicable(op),
      kinds = new Set(targets.map((t) => t.kind))
    if (!targets.length) return '无可用素材'
    const type = kinds.has('image')
      ? '张图片'
      : kinds.size > 1
        ? '段音视频'
        : kinds.has('video')
          ? '段视频'
          : '段音频'
    return `${targets.length} ${type}`
  }
  const scope = (op: MediaOp) =>
    list.length > 1 ? <span className="text-xs text-ink-muted">{scopeText(op)}</span> : null

  // 打开时读一次资产元信息：裁剪要有像素尺寸，抽帧和截取要知道时长
  const toggle = () => {
    const next = !open
    // 重新打开先看到全部工具；填过的数值仍保留
    if (next) setForm(null)
    setOpen(next)
    setAnchorEl(btnRef.current)
  }
  useEffect(() => {
    if (!open || meta || !metaAssetId) return
    let alive = true
    loadAssetMeta(metaAssetId)
      .then((asset) => {
        if (alive) setMeta({ assetId: metaAssetId, asset })
      })
      .catch(() => {
        if (alive) notify('读不到素材信息')
      })
    return () => {
      alive = false
    }
  }, [open, meta, metaAssetId, notify])

  const set = (key: string, value: string) => {
    setValues((v) => ({ ...v, [key]: value }))
    if (error?.key === key) setError(null)
  }

  /** 多选时按目标顺序逐个加工，失败的跳过并如实报数；上一轮还没完时不重复发起 */
  const runAll = async (op: MediaOp, make: (t: MediaTarget) => MediaDeriveRequest) => {
    const targets = applicable(op)
    if (!writable)
      return notify(
        engine.doc.readOnly ? '当前画布只读，不能加工素材。' : '所选素材已锁定，请先解锁。',
      )
    if (!targets.length) return notify('所选素材不支持此操作')
    const pending = run(targets, make, { skipped: list.length - targets.length })
    setOpen(false)
    await pending
  }

  // 批量时每个目标用自己的 assetId；区间、尺寸类参数按首个适用素材的信息校验
  const submit = async () => {
    if (form === 'crop') {
      const rect = cropRect(
        {
          left: num(values.left ?? '0'),
          top: num(values.top ?? '0'),
          // 宽高留空表示从当前偏移到边缘，保留用户明确填写的尺寸。
          width: num(values.width?.trim() || cropWidth),
          height: num(values.height?.trim() || cropHeight),
        },
        { width: meta?.width, height: meta?.height, kind: formTargets[0]?.kind },
      )
      if ('error' in rect) {
        if (
          (rect.field === 'width' && !values.width?.trim() && meta?.width === undefined) ||
          (rect.field === 'height' && !values.height?.trim() && meta?.height === undefined)
        )
          return invalid(rect.field, '正在读取素材尺寸，请稍后再试', 'imageSize')
        return invalid(rect.field, rect.error)
      }
      await runAll('crop', (t) => ({ op: 'crop', assetId: t.assetId, ...rect }))
      return
    }
    if (form === 'trim') {
      const start = parseTimecode(values.start ?? '0')
      const end = parseTimecode(values.end ?? String(meta?.duration ?? ''))
      if (start === null) return invalid('start', '入点时间格式无效，示例：12.5 或 1:02')
      if (end === null)
        return invalid(
          'end',
          meta?.duration === undefined && values.end === undefined
            ? '正在读取素材时长，请稍后再试'
            : '出点时间格式无效，示例：12.5 或 1:02',
          meta?.duration === undefined && values.end === undefined ? 'duration' : undefined,
        )
      if (meta?.duration !== undefined && end > meta.duration + 0.05)
        return invalid('end', `出点超出素材长度（只有 ${meta.duration} 秒）`)
      const range = clampRange(start, end, meta?.duration)
      if (!range) return invalid('end', '出点要大于入点，且不能超出素材长度')
      await runAll('trim', (t) => ({ op: 'trim', assetId: t.assetId, ...range }))
      return
    }
    if (form === 'speed') {
      const speed = validSpeed(num(values.speed ?? '2'))
      if (speed === null) return invalid('speed', '倍数需为 0.25–4 之间的数字')
      await runAll('speed', (t) => ({
        op: 'speed',
        assetId: t.assetId,
        speed,
        keepPitch: values.keepPitch !== 'no',
      }))
      return
    }
    if (form === 'split') {
      let segments: Array<{ start: number; end: number }>
      try {
        segments = audioSplitPlan(
          meta?.duration,
          values.splitMode ?? 'even',
          values.intervals ?? '',
          num(values.count ?? '2'),
        )
      } catch (error) {
        notify((error as Error).message)
        return
      }
      await runAll('split', (t) => ({ op: 'split', assetId: t.assetId, segments }))
      return
    }
    if (form === 'frame') {
      const at = values.at === undefined ? frameAt : parseTimecode(values.at)
      if (at === null) return invalid('at', '时间格式无效，示例：12.5 或 1:02')
      // 批量目标各有时长，不拿首项的边界拦下其他可成功的素材。
      if (formTargets.length === 1 && meta?.duration !== undefined && at >= meta.duration)
        return invalid('at', `取帧时间需早于视频末尾（${meta.duration} 秒）`)
      await runAll('frame', (t) => ({ op: 'frame', assetId: t.assetId, at }))
    }
  }

  /** 直接就能做的操作 */
  const quick = (op: 'rotate' | 'flip' | 'separate') =>
    runAll(op, (t) =>
      op === 'rotate'
        ? { op: 'rotate', assetId: t.assetId, angle: 90 }
        : op === 'flip'
          ? { op: 'flip', assetId: t.assetId, axis: 'horizontal' }
          : { op: 'separate', assetId: t.assetId },
    )

  const field = (key: string, label: string, placeholder: string, fallback = '') => (
    <label className="ui-field">
      <span className="ui-label">{label}</span>
      <Input
        ref={(input) => {
          if (input) inputs.current.set(key, input)
          else inputs.current.delete(key)
        }}

        aria-invalid={error?.key === key || undefined}
        aria-describedby={error?.key === key ? errorId : undefined}
        value={values[key] ?? fallback}
        placeholder={placeholder}
        onChange={(e) => set(key, e.target.value)}
      />
    </label>
  )

  return (
    <>
      <Button
        ref={(button) => {
          btnRef.current = button
          creation.trigger.current = button
        }}

        {...mediaButton[variant]}
        className="ui-btn-menu"
        aria-expanded={open}
        disabled={busy}
        onClick={toggle}
        title={
          actions.length
            ? '裁剪、变速、抽帧等本地加工，结果是新素材，原素材不变'
            : '当前环境暂不支持所选素材的加工'
        }
      >
        <Icon name="sliders" size={14} />
        {label}
        <Icon name="chevronDown" size={12} />
      </Button>

      {busy && (
        <>
          <span role="status" className="ui-bar-text">
            正在加工…
          </span>
          <Button {...mediaButton[variant]} onClick={(event) => cancel(event.currentTarget)}>
            取消加工
          </Button>
        </>
      )}

      {creation.pending && (
        <Button
          {...mediaButton[variant]}
          disabled={creation.pending.signal.aborted}
          onClick={(event) => creation.cancel(event.currentTarget)}
        >
          {creation.pending.signal.aborted ? '取消中…' : '取消取帧'}
        </Button>
      )}
      {creation.overlay}
      <AnimatePresence>
        {advanced && list.length === 1 && first.kind === 'video' && (
          <AdvancedVideo
            key={`${first.elId}:${first.assetId}:${advanced}`}
            engine={engine}
            target={first}
            operation={advanced}
            onClose={() => setAdvanced(null)}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {open && (
          <Popover
            anchor={anchorEl}
            onClose={() => setOpen(false)}
            label={label}
            width={form === 'crop' ? 320 : 280}
            scrollKey={form ?? 'actions'}
          >
            {form ? (
              <>
                <div className="ui-menu-label">
                  {opLabel(form as MediaOp)}
                  {list.length > 1 && ` · ${scopeText(form as MediaOp)}`}
                </div>
                {!formTargets.length && (
                  <p role="alert" className="ui-help">
                    当前环境暂不支持此操作，请返回选择其他操作。
                  </p>
                )}
                {error && (
                  <p id={errorId} role="alert" className="ui-help text-danger">
                    {error.message}
                  </p>
                )}
                {form === 'crop' && (
                  <>
                    {formTargets.length === 1 && meta?.width && meta.height && (
                      <CropArea
                        assetId={formTargets[0]!.assetId}
                        kind={formTargets[0]!.kind}
                        size={{ width: meta.width, height: meta.height }}
                        rect={cropDraft}
                        onChange={(rect) => {
                          setError(null)
                          setValues({
                            left: String(rect.left),
                            top: String(rect.top),
                            width: String(rect.width),
                            height: String(rect.height),
                          })
                        }}
                      />
                    )}
                    <div className="grid grid-cols-4 gap-2">
                      {field('left', '左', '0')}
                      {field('top', '上', '0')}
                      {field('width', '宽', cropWidth, cropWidth)}
                      {field('height', '高', cropHeight, cropHeight)}
                    </div>
                    <p className="ui-help pt-1">
                      {meta?.width !== undefined &&
                        meta?.height !== undefined &&
                        `${formTargets[0]?.kind === 'video' ? '视频' : '图片'} ${meta.width} × ${meta.height} 像素。`}
                      在画面上拖动选择范围，也可以直接填数字。
                      {formTargets[0]?.kind === 'video' &&
                        '视频按摆正后的画面裁剪，宽高须为偶数；保留首条音轨，输出新 MP4。'}
                    </p>
                  </>
                )}
                {form === 'trim' && (
                  <div className="grid grid-cols-2 gap-2">
                    {field('start', '入点', '0:00')}
                    {field(
                      'end',
                      '出点',
                      formatTimecode(meta?.duration ?? 0),
                      String(meta?.duration ?? ''),
                    )}
                  </div>
                )}
                {form === 'speed' && (
                  <>
                    <div className="flex flex-wrap gap-1 pb-2">
                      {SPEEDS.map((s) => (
                        <button
                          key={s}
                          type="button"
                          className="ui-chip ui-chip-btn"
                          aria-pressed={num(values.speed ?? '2') === s}
                          onClick={() => set('speed', String(s))}
                        >
                          {s}×
                        </button>
                      ))}
                    </div>
                    {field('speed', '倍数', '2')}
                    <p className="ui-help pt-1">支持 0.25–4×。</p>
                    {formTargets.some((t) => t.kind === 'audio') && (
                      <label className="flex items-center gap-2 pt-2 text-sm">
                        <input
                          type="checkbox"
                          checked={values.keepPitch !== 'no'}
                          onChange={(e) => set('keepPitch', e.target.checked ? 'yes' : 'no')}
                        />
                        保留音频素材的音调
                        {formTargets.some((t) => t.kind === 'video') && '（视频始终保留音调）'}
                      </label>
                    )}
                  </>
                )}
                {form === 'split' && (
                  <>
                    <div className="ui-field">
                      <span className="ui-label">分段方式</span>
                      <Select
                        aria-label="分段方式"
                        className="ui-input"
                        value={values.splitMode ?? 'even'}
                        options={[
                          { value: 'even', label: '等分' },
                          { value: 'cuts', label: '自定义切点' },
                          { value: 'ranges', label: '自定义区间' },
                        ]}
                        onChange={(value) => {
                          set('splitMode', value)
                          set('intervals', '')
                        }}
                      />
                    </div>
                    {list.length === 1 && first.kind === 'audio' && (
                      <TranscriptionSplitPlan
                        engine={engine}
                        target={first}
                        duration={meta?.duration}
                        onPlan={(text) => {
                          setValues((previous) => ({
                            ...previous,
                            splitMode: 'ranges',
                            intervals: text,
                          }))
                          setError(null)
                        }}
                        onDraftCreated={() => setOpen(false)}
                      />
                    )}
                    {(values.splitMode ?? 'even') === 'even' ? (
                      field('count', '切成几段', '2')
                    ) : (
                      <label className="ui-field">
                        <span className="ui-label">
                          {values.splitMode === 'cuts'
                            ? '切点（秒或时间码，逗号分隔）'
                            : '区间（每行：开始 - 结束）'}
                        </span>
                        <textarea
                          aria-label={values.splitMode === 'cuts' ? '音频切点' : '音频区间'}
                          className="ui-input"
                          rows={3}
                          value={values.intervals ?? ''}
                          placeholder={
                            values.splitMode === 'cuts' ? '1.2, 3.5, 0:08' : '0 - 1.2\n1.2 - 3.5'
                          }
                          onChange={(e) => set('intervals', e.target.value)}
                        />
                      </label>
                    )}
                    <SplitPreview
                      duration={meta?.duration}
                      mode={values.splitMode ?? 'even'}
                      value={values.intervals ?? ''}
                      count={num(values.count ?? '2')}
                    />
                  </>
                )}
                {form === 'frame' && field('at', '第几秒', '0:00', formatTimecode(frameAt, 3))}
                <div className="flex gap-2 pt-3">
                  <Button
                    size="sm"
                    onClick={() => {
                      setForm(null)
                      setValues({})
                    }}
                  >
                    返回
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="flex-1"
                    disabled={busy || !writable || !formTargets.length}
                    onClick={() => void submit()}
                  >
                    {busy ? '处理中…' : '开始加工'}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <div className="ui-menu-label">
                  {list.length > 1 ? `本地处理 · 已选择 ${list.length} 个素材` : '本地处理'}
                </div>
                {list.length > 1 && <p className="ui-help px-2 pb-2">每项操作仅处理适用的素材。</p>}
                <p className="ui-help px-2 pb-2">结果是新素材，保留原文件，不调用生成模型。</p>
                {capsError && (
                  <div className="ui-help px-2 pb-2">
                    无法读取本地媒体能力。
                    <button
                      type="button"
                      className="underline"
                      onClick={() => {
                        void mediaCaps()
                          .then((value) => {
                            setCaps(value)
                            setCapsError(false)
                          })
                          .catch(() => setCapsError(true))
                      }}
                    >
                      重试读取能力
                    </button>
                  </div>
                )}
                {!writable && (
                  <p role="status" className="ui-help px-2 pb-2">
                    {engine.doc.readOnly
                      ? '当前画布只读，不能加工素材。'
                      : '所选素材已锁定，请先解锁。'}
                  </p>
                )}
                {!actions.length && (
                  <p role="status" className="ui-help px-2 pb-2">
                    {caps?.ffmpeg === false
                      ? '本机未提供 ffmpeg，音视频本地加工暂不可用。'
                      : '当前选择没有适用的本地加工操作。'}
                  </p>
                )}
                <fieldset disabled={!writable} aria-label="本地处理">
                  {actions.includes('crop') && (
                    <Button
                      variant="menu"
                      className="justify-between"
                      onClick={() => {
                        setValues({ left: '0', top: '0' })
                        setForm('crop')
                      }}
                    >
                      裁剪
                    </Button>
                  )}
                  {actions.includes('rotate') &&
                    ([90, 180, 270] as const).map((angle) => (
                      <Button
                        key={angle}
                        variant="menu"
                        className="justify-between"
                        onClick={() =>
                          void runAll('rotate', (t) => ({
                            op: 'rotate',
                            assetId: t.assetId,
                            angle,
                          }))
                        }
                      >
                        旋转 {angle}° {scope('rotate')}
                      </Button>
                    ))}
                  {actions.includes('flip') && (
                    <>
                      <Button
                        variant="menu"
                        className="justify-between"
                        onClick={() => void quick('flip')}
                      >
                        左右翻转 {scope('flip')}
                      </Button>
                      <Button
                        variant="menu"
                        className="justify-between"
                        onClick={() =>
                          void runAll('flip', (t) => ({
                            op: 'flip',
                            assetId: t.assetId,
                            axis: 'vertical',
                          }))
                        }
                      >
                        上下翻转 {scope('flip')}
                      </Button>
                    </>
                  )}
                  {actions.includes('trim') && (
                    <Button
                      variant="menu"
                      className="justify-between"
                      onClick={() => {
                        setValues({ start: '0:00' })
                        setForm('trim')
                      }}
                    >
                      截取一段
                    </Button>
                  )}
                  {actions.includes('speed') && (
                    <Button
                      variant="menu"
                      className="justify-between"
                      onClick={() => {
                        setValues({ speed: '2', keepPitch: 'yes' })
                        setForm('speed')
                      }}
                    >
                      变速 {scope('speed')}
                    </Button>
                  )}
                  {actions.includes('split') && (
                    <Button
                      variant="menu"
                      className="justify-between"
                      onClick={() => {
                        setValues({ count: '2' })
                        setForm('split')
                      }}
                    >
                      手动切分
                    </Button>
                  )}
                  {actions.includes('separate') && (
                    <Button
                      variant="menu"
                      className="justify-between"
                      onClick={() => void quick('separate')}
                    >
                      分离音频与画面 {scope('separate')}
                    </Button>
                  )}
                  {actions.includes('frame') && (
                    <Button
                      variant="menu"
                      className="justify-between"
                      onClick={() => {
                        // 正在画布上播放时，默认取当前画面
                        const time = list.length === 1 ? playheadOf(first.elId) : null
                        setFrameAt(time ?? 0)
                        setValues({})
                        setForm('frame')
                      }}
                    >
                      抽帧成图片 {scope('frame')}
                    </Button>
                  )}
                  {first.kind === 'video' && list.length === 1 && (
                    <>
                      <Button
                        variant="menu"
                        disabled={!caps?.ffmpeg || !caps.regionRepair}
                        title={
                          !caps?.ffmpeg
                            ? '本机缺少 ffmpeg'
                            : !caps.regionRepair
                              ? '本机缺少区域插值滤镜'
                              : '用周围背景填补固定矩形'
                        }
                        onClick={() => {
                          setOpen(false)
                          setAdvanced('repair-region')
                        }}
                      >
                        区域修补（本地插值）
                      </Button>
                      <Button
                        variant="menu"
                        disabled={!caps?.ffmpeg}
                        title={
                          !caps?.ffmpeg ? '本机缺少 ffmpeg' : '用另一个视频替换指定时间段的画面'
                        }
                        onClick={() => {
                          setOpen(false)
                          setAdvanced('replace-range')
                        }}
                      >
                        片段替换
                      </Button>
                    </>
                  )}
                  {first.kind === 'video' && list.length === 1 && (
                    <Button
                      variant="menu"
                      disabled={caps?.ffmpeg === false}
                      title={
                        caps?.ffmpeg === false ? '本机缺少 ffmpeg，无法检测切点与抽帧' : undefined
                      }
                      onClick={() => {
                        if (!creation.check()) return
                        const source = engine.doc.get(first.elId)
                        if (
                          engine.doc.readOnly ||
                          !source ||
                          elementMedia(source)?.assetId !== first.assetId
                        ) {
                          notify('原视频已变化，请重新选择')
                          return
                        }
                        const id = deriveNode(
                          engine,
                          useCatalog.getState().catalog,
                          first.elId,
                          SHOT_ANALYSIS_TYPE,
                          { inputPort: 'video', sourceAssetId: first.assetId },
                        )
                        if (id) {
                          setOpen(false)
                          useCanvas.getState().openShotAnalysis(id)
                        } else notify('没有找到本地拉片节点，请刷新节点目录')
                      }}
                    >
                      本地拉片
                    </Button>
                  )}
                </fieldset>
                {creation.menu}
              </>
            )}
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}

/** 多选素材的批量加工：逐个处理适用素材，共用变速或抽帧设置 */
export function MediaBatchTools({ engine, targets }: { engine: Engine; targets: MediaTarget[] }) {
  const ops = batchMediaOps(targets)
  if (!targets.length || !ops.length) return null
  return (
    <MediaTools
      key={targets.map((t) => `${t.elId}:${t.assetId}`).join(',')}
      engine={engine}
      target={targets}
      label="批量加工"
      ops={ops}
    />
  )
}
