import { parseCamera, type Shot, shotPresets } from '@plein/nodes'
import type { CSSProperties } from 'react'

/**
 * 镜头语言的示意图：用同一个小场景演示运镜、景别、机位、光线和焦距。
 * 只说明「选了会怎样」，不代表模型的实际结果。
 */

type View = readonly [x: number, y: number, w: number, h: number]
const FULL: View = [0, 0, 96, 64]

/** 场景分三层，运镜时各层移动的快慢不同，才看得出是推近还是变焦 */
function Scene({ view = FULL, move, blur }: { view?: View; move?: string; blur?: number }) {
  const soft: CSSProperties | undefined = blur ? { filter: `blur(${blur}px)` } : undefined
  return (
    <svg
      aria-hidden
      viewBox={view.join(' ')}
      preserveAspectRatio="xMidYMid slice"
      className="studio-scene"
      data-move={move}
    >
      <g className="scene-all">
        <g className="scene-back" style={soft}>
          <rect x="-96" y="-64" width="288" height="192" className="scene-sky" />
          <circle cx="72" cy="14" r="6" className="scene-sun" />
          <path
            d="M-96 46 L-40 24 L-12 40 L14 18 L40 38 L66 22 L96 42 L130 24 L192 46 V128 H-96 Z"
            className="scene-hill"
          />
          <rect x="-96" y="50" width="288" height="78" className="scene-ground" />
        </g>
        <g className="scene-figure">
          <path d="M43 60 L45 42 H51 L53 60 H49.5 L48 48 L46.5 60 Z" className="scene-legs" />
          <path d="M41 44 Q40 28 48 28 Q56 28 55 44 Z" className="scene-body" />
          <circle cx="48" cy="21.5" r="5.5" className="scene-face" />
          <path d="M42 21 Q42 14.5 48 14.5 Q54 14.5 54 21 Q51 17.5 47 18.5 Q44 19 42 21 Z" />
          <circle cx="46" cy="22" r="0.7" />
          <circle cx="50" cy="22" r="0.7" />
        </g>
        <g className="scene-front">
          <path d="M4 66 Q2 44 10 38 Q10 50 14 44 Q16 54 13 66 Z" />
          <path d="M84 66 Q82 50 90 42 Q92 54 95 50 Q96 58 93 66 Z" />
        </g>
      </g>
    </svg>
  )
}

const SIZE_VIEW: Record<Shot['shotSize'], View> = {
  远景: [-48, -32, 192, 128],
  全景: [6, 8, 84, 56],
  中景: [18, 11, 60, 40],
  近景: [27, 12, 42, 28],
  特写: [36, 13.5, 24, 16],
}
export const SizePreview = ({ size }: { size: Shot['shotSize'] }) => (
  <Scene view={SIZE_VIEW[size]} />
)

export const MovePreview = ({ id }: { id: string }) => <Scene move={id} />

/** 侧面看：摄影机在哪、朝哪拍 */
const ANGLES: Record<string, readonly [x: number, y: number]> = {
  'plein/angle-eye': [16, 24],
  'plein/angle-low': [16, 56],
  'plein/angle-high': [18, 8],
  'plein/angle-bird': [66, 5],
}
export function AnglePreview({ id }: { id: string }) {
  if (id === 'plein/angle-pov') return <Scene move="pov" />
  const over = id === 'plein/angle-ots'
  const [x, y] = ANGLES[id] ?? [12, 20]
  const person = (at: number, scale = 1) => (
    <g transform={`translate(${at} ${58 - 38 * scale}) scale(${scale})`}>
      <circle cx="0" cy="5" r="5" />
      <path d="M-6 38 L-6 18 Q-6 11 0 11 Q6 11 6 18 L6 38 Z" />
    </g>
  )
  const target = y > 40 ? 28 : y < 7 ? 20 : 25
  const turn = (Math.atan2(target - y, 66 - x) * 180) / Math.PI
  return (
    <svg aria-hidden viewBox="0 0 96 64" className="studio-diagram">
      <path d="M4 58 H92" className="diagram-line" />
      {person(66, 1)}
      {over && person(34, 1)}
      <g transform={`translate(${x} ${y}) rotate(${turn})`} className="diagram-camera">
        <path d="M6 0 L40 -9 V9 Z" className="diagram-cone" />
        <rect x="-7" y="-4.5" width="11" height="9" rx="2" />
        <path d="M4 -2.5 L8 -4.5 V4.5 L4 2.5 Z" />
      </g>
    </svg>
  )
}

/** 一个球加背景，足够分清光从哪来、多硬、什么颜色 */
const LIGHTS: Record<string, readonly [ball: string, room: string]> = {
  natural: ['circle at 38% 30%, #fff6ea, #d9c3ac 55%, #9a8674', '#dfe5e6, #c5cdcf'],
  back: ['circle at 50% 50%, #2a241f 62%, #ffe2ad 74%', '#fff0cf, #d8a867'],
  side: ['circle at 8% 48%, #ffeeda, #a98568 38%, #1c1714 72%', '#4a443f, #221f1d'],
  golden: ['circle at 24% 42%, #ffe3a6, #e09a4a 50%, #7a421d', '#ffd08a, #c9773a'],
  overcast: ['circle at 50% 18%, #e6e8e9, #b9bfc2 60%, #90979b', '#cfd5d8, #b2babe'],
  neon: ['circle at 14% 40%, #ff5fa8, #5a2a78 48%, #19c5c0 96%', '#1b1238, #0c2438'],
  candle: ['circle at 40% 84%, #ffc873, #a85a22 38%, #1a0d07 76%', '#3a1d0d, #120805'],
  hard: ['circle at 50% 6%, #ffffff, #cdb9a4 30%, #171412 52%', '#8b8178, #4c4640'],
  blue: ['circle at 40% 26%, #bcd3f2, #5d7cae 54%, #26385f', '#5d7fb8, #22335c'],
  moon: ['circle at 68% 20%, #dfe9f6, #5c6d88 34%, #0f1725 74%', '#1d2a42, #0a0f1a'],
  beam: ['circle at 58% 14%, #fff3d2, #a88b63 40%, #241d15 78%', '#6b5a43, #1f1913'],
  silhouette: ['circle at 50% 50%, #0b0a0a 70%, #1c1613', '#ffd9a0, #e8843f'],
  rembrandt: ['circle at 26% 22%, #ffe9cf, #b88961 36%, #1d140f 70%', '#33271f, #15100d'],
  high: ['circle at 46% 34%, #ffffff, #f3e9e0 60%, #dccfc4', '#ffffff, #f1efec'],
  low: ['circle at 22% 28%, #d9b490, #4a3324 34%, #070505 66%', '#0f0c0b, #050404'],
  fluorescent: ['circle at 50% 10%, #f0fbf0, #b4c9b7 56%, #6f8474', '#cfe0d2, #93a899'],
  fire: ['circle at 26% 74%, #ffb14a, #c4501b 40%, #260c06 78%', '#5a1f0c, #1a0805'],
}
export function LightPreview({ id }: { id: string }) {
  const [ball, room] = LIGHTS[id.replace('plein/light-', '')] ?? LIGHTS.natural!
  return (
    <span
      aria-hidden
      className="studio-light"
      style={{ background: `linear-gradient(${room})` }}
      data-beam={id === 'plein/light-beam' || undefined}
    >
      <span style={{ background: `radial-gradient(${ball})` }} />
    </span>
  )
}

const FOCAL_VIEW: Record<string, View> = {
  '14': [-36, -28, 168, 112],
  '24': [-14, -10, 124, 83],
  '35': [0, 0, 96, 64],
  '50': [12, 6, 72, 48],
  '85': [24, 9, 48, 32],
  '135': [33, 12, 30, 20],
}
const BLUR: Record<string, number> = { '1.4': 2.4, '2.8': 1.2, '5.6': 0.4, '11': 0 }

/** 焦距决定取景多宽，光圈决定背景多虚，机身和镜头决定质感 */
export function CameraPreview({ value }: { value: string }) {
  const { picks } = parseCamera(value)
  return (
    <span className="studio-camera" aria-hidden data-body={picks.body} data-lens={picks.lens}>
      <Scene view={FOCAL_VIEW[picks.focal ?? '35']} blur={BLUR[picks.aperture ?? '11']} />
    </span>
  )
}

export const PalettePreview = ({ colors }: { colors: readonly string[] }) => (
  <span aria-hidden className="studio-palette">
    {colors.map((color) => (
      <span key={color} style={{ background: color }} />
    ))}
  </span>
)

/** 运镜、角度、光影预设的示意图 */
export function PresetPreview({ id }: { id: string }) {
  if (id.startsWith('plein/cam-')) return <MovePreview id={id.slice('plein/cam-'.length)} />
  if (id.startsWith('plein/angle-')) return <AnglePreview id={id} />
  if (id.startsWith('plein/light-')) return <LightPreview id={id} />
  return null
}

const byText = new Map(
  shotPresets.flatMap((preset) => [
    [preset.title, preset],
    [preset.template, preset],
  ]),
)
/** 文字正好是某个预设的名称或内容时返回它；其余手写内容没有 */
export const presetOf = (value: string | undefined) => byText.get(value?.trim() ?? '')
