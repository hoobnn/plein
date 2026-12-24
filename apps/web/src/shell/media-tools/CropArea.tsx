import type { AssetKind } from '@plein/protocol'
import { useRef, useState } from 'react'
import { assetUrls } from '../../api/client'
import type { CropRect } from '../../canvas/media'

const RATIOS = [
  { label: '16:9', value: 16 / 9 },
  { label: '9:16', value: 9 / 16 },
  { label: '1:1', value: 1 },
  { label: '4:3', value: 4 / 3 },
  { label: '3:4', value: 3 / 4 },
]

/** 视频宽高要偶数像素：向下取偶 */
const even = (n: number, kind: AssetKind) => (kind === 'video' ? n - (n % 2) : n)

/** 按比例居中取最大的一块 */
export function centeredCrop(
  size: { width: number; height: number },
  ratio: number,
  kind: AssetKind,
): CropRect {
  const wide = size.width / size.height > ratio
  const width = Math.max(1, even(Math.round(wide ? size.height * ratio : size.width), kind))
  const height = Math.max(1, even(Math.round(wide ? size.height : size.width / ratio), kind))
  return {
    left: Math.floor((size.width - width) / 2),
    top: Math.floor((size.height - height) / 2),
    width,
    height,
  }
}

/**
 * 裁剪的画面预览：空白处拖出新的范围，在范围里拖动则移动它；常用画幅一键居中。
 * 下面的数字输入照样能精确改，两边始终一致。
 */
export function CropArea({
  assetId,
  kind,
  size,
  rect,
  onChange,
}: {
  assetId: string
  kind: AssetKind
  size: { width: number; height: number }
  /** 数字还没填对时为 null，只显示画面 */
  rect: CropRect | null
  onChange(rect: CropRect): void
}) {
  const drag = useRef<{ x: number; y: number; from: CropRect | null } | null>(null)
  const [broken, setBroken] = useState(false)
  const clamp = (n: number, max: number) => Math.max(0, Math.min(Math.round(n), max))
  const point = (e: React.PointerEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    return {
      x: clamp(((e.clientX - box.left) / box.width) * size.width, size.width),
      y: clamp(((e.clientY - box.top) / box.height) * size.height, size.height),
    }
  }
  const pct = (n: number, total: number) => `${(n / total) * 100}%`
  const full =
    !!rect && !rect.left && !rect.top && rect.width === size.width && rect.height === size.height
  const whole = { left: 0, top: 0, width: even(size.width, kind), height: even(size.height, kind) }
  const same = (r: CropRect) =>
    !!rect &&
    rect.left === r.left &&
    rect.top === r.top &&
    rect.width === r.width &&
    rect.height === r.height
  return (
    <div className="flex flex-col gap-related">
      {!broken && (
        <div className="flex justify-center rounded-md bg-surface-2">
          <div
            data-testid="crop-area"
            className="relative max-w-full cursor-crosshair touch-none overflow-hidden"
            style={{ aspectRatio: `${size.width} / ${size.height}`, height: 200 }}
            onPointerDown={(e) => {
              if (e.button !== 0) return
              e.preventDefault()
              e.currentTarget.setPointerCapture(e.pointerId)
              const p = point(e)
              const inside =
                !!rect &&
                !full &&
                p.x >= rect.left &&
                p.x <= rect.left + rect.width &&
                p.y >= rect.top &&
                p.y <= rect.top + rect.height
              drag.current = { ...p, from: inside ? rect : null }
            }}
            onPointerMove={(e) => {
              const start = drag.current
              if (!start) return
              const p = point(e)
              if (start.from)
                return onChange({
                  ...start.from,
                  left: clamp(start.from.left + p.x - start.x, size.width - start.from.width),
                  top: clamp(start.from.top + p.y - start.y, size.height - start.from.height),
                })
              const width = even(Math.abs(p.x - start.x), kind)
              const height = even(Math.abs(p.y - start.y), kind)
              if (width < 2 || height < 2) return
              onChange({
                left: Math.min(p.x, start.x),
                top: Math.min(p.y, start.y),
                width,
                height,
              })
            }}
            onPointerUp={() => (drag.current = null)}
            onPointerCancel={() => (drag.current = null)}
          >
            <img
              src={assetUrls.variant(assetId, kind === 'video' ? 'poster' : 'thumb-1024')}
              alt=""
              draggable={false}
              onError={() => setBroken(true)}
              className="size-full object-fill"
            />
            {rect && (
              <span
                aria-hidden
                className="absolute shadow-[0_0_0_999px_rgb(0_0_0/0.5)] outline-2 -outline-offset-1 outline-accent"
                style={{
                  left: pct(rect.left, size.width),
                  top: pct(rect.top, size.height),
                  width: pct(rect.width, size.width),
                  height: pct(rect.height, size.height),
                }}
              />
            )}
          </div>
        </div>
      )}
      <div role="group" aria-label="裁剪画幅" className="flex flex-wrap gap-tight">
        <button
          type="button"
          className="ui-chip ui-chip-btn"
          aria-pressed={same(whole)}
          onClick={() => onChange(whole)}
        >
          全图
        </button>
        {RATIOS.map((r) => (
          <button
            key={r.label}
            type="button"
            className="ui-chip ui-chip-btn"
            aria-pressed={same(centeredCrop(size, r.value, kind))}
            onClick={() => onChange(centeredCrop(size, r.value, kind))}
          >
            {r.label}
          </button>
        ))}
      </div>
    </div>
  )
}
