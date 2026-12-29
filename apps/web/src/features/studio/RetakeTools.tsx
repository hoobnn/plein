import { useState } from 'react'
import { assetUrls } from '../../api/client'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { Segmented } from '../../ui/Segmented'
import { Slider } from '../../ui/Slider'
import { managePresets, usePresets } from '../presets/catalog'
import { PresetCover } from '../presets/PresetCover'
import { LightPreview } from './Previews'
import {
  angleInstruction,
  type CameraMove,
  describeMove,
  isStill,
  lightInstruction,
  STILL,
} from './retake'

const SHORTCUTS: ReadonlyArray<{ label: string; move: Partial<CameraMove> }> = [
  { label: '左侧', move: { turn: -45 } },
  { label: '右侧', move: { turn: 45 } },
  { label: '背面', move: { turn: 180 } },
  { label: '俯拍', move: { tilt: 45 } },
  { label: '仰拍', move: { tilt: -30 } },
]

/** 画面上方的改图工具：换机位、重新打光。结果是新的一版，原来的留着。 */
export function RetakeTools({
  assetId,
  disabled,
  onRetake,
}: {
  assetId: string
  disabled: boolean
  onRetake(instruction: string, lighting?: string[]): void
}) {
  const [open, setOpen] = useState<{ kind: 'angle' | 'light'; anchor: HTMLElement } | null>(null)
  const lights = usePresets().filter((p) => p.kind === 'camera.light')
  const [move, setMove] = useState<CameraMove>(STILL)
  const toggle = (kind: 'angle' | 'light', anchor: HTMLElement) =>
    setOpen(open?.kind === kind ? null : { kind, anchor })
  const retake = (instruction: string, lighting?: string[]) => {
    setOpen(null)
    setMove(STILL)
    onRetake(instruction, lighting)
  }
  return (
    <div className="studio-tools" role="toolbar" aria-label="画面工具">
      <Button
        variant="toolbar"
        disabled={disabled}
        aria-expanded={open?.kind === 'angle'}
        onClick={(event) => toggle('angle', event.currentTarget)}
      >
        <Icon name="video" size={14} />
        换机位
      </Button>
      <Button
        variant="toolbar"
        disabled={disabled}
        aria-expanded={open?.kind === 'light'}
        onClick={(event) => toggle('light', event.currentTarget)}
      >
        <Icon name="sun" size={14} />
        重新打光
      </Button>
      <AnimatePresence>
        {open?.kind === 'angle' && (
          <Popover
            key="angle"
            anchor={open.anchor}
            placement="below"
            label="换机位"
            width={360}
            onClose={() => setOpen(null)}
          >
            <Orbit assetId={assetId} move={move} />
            <div className="flex flex-wrap gap-1">
              {SHORTCUTS.map((item) => (
                <Button
                  key={item.label}
                  variant="secondary"
                  size="sm"
                  onClick={() => setMove({ ...STILL, ...item.move })}
                >
                  {item.label}
                </Button>
              ))}
            </div>
            <Dial
              label="水平"
              text={`${move.turn}°`}
              value={move.turn}
              min={-180}
              max={180}
              onChange={(turn) => setMove({ ...move, turn })}
            />
            <Dial
              label="俯仰"
              text={`${move.tilt}°`}
              value={move.tilt}
              min={-45}
              max={75}
              onChange={(tilt) => setMove({ ...move, tilt })}
            />
            <Segmented
              label="远近"
              layout="block"
              value={move.distance}
              options={[
                { value: 'near', label: '靠近' },
                { value: 'same', label: '不变' },
                { value: 'far', label: '拉远' },
              ]}
              onChange={(distance) => setMove({ ...move, distance })}
            />
            <Button
              variant="primary"
              disabled={isStill(move)}
              onClick={() => retake(angleInstruction(move))}
            >
              生成新机位
            </Button>
            <p className="ui-help">{describeMove(move) || '选择机位后生成新版本，原画面保留'}</p>
          </Popover>
        )}
        {open?.kind === 'light' && (
          <Popover
            key="light"
            anchor={open.anchor}
            placement="below"
            label="重新打光"
            width={380}
            onClose={() => setOpen(null)}
          >
            <div className="flex flex-wrap items-center justify-between gap-tight">
              <p className="ui-help">选择后按新光线生成一个版本，原画面保留</p>
              <Button
                variant="quiet"
                size="sm"
                onClick={() => {
                  setOpen(null)
                  managePresets('camera.light')
                }}
              >
                管理光影
              </Button>
            </div>
            <div className="studio-options">
              {lights.map((light) => (
                <button
                  key={light.id}
                  type="button"
                  className="studio-option"
                  title={light.template}
                  onClick={() => retake(lightInstruction(light.template), light.images)}
                >
                  <span className="studio-option-art">
                    {light.images?.[0] ? (
                      <PresetCover id={light.images[0]} />
                    ) : light.id.startsWith('plein/') ? (
                      <LightPreview id={light.id} />
                    ) : (
                      <Icon name="sun" size={16} />
                    )}
                  </span>
                  <span className="w-full truncate">{light.title}</span>
                </button>
              ))}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </div>
  )
}

function Dial({
  label,
  text,
  value,
  min,
  max,
  onChange,
}: {
  label: string
  text: string
  value: number
  min: number
  max: number
  onChange(value: number): void
}) {
  return (
    <div className="flex items-center gap-3 px-1 text-xs">
      <span className="w-6 flex-none text-ink-muted">{label}</span>
      <Slider
        aria-label={label}
        aria-valuetext={text}
        value={value}
        min={min}
        max={max}
        step={15}
        onValueChange={onChange}
      />
      <span className="w-10 flex-none text-right tabular-nums">{text}</span>
    </div>
  )
}

/** 主体在中间，摄影机沿圆轨道走：转到背后时变小、被画面挡住 */
function Orbit({ assetId, move }: { assetId: string; move: CameraMove }) {
  const turn = (move.turn * Math.PI) / 180
  const tilt = (move.tilt * Math.PI) / 180
  const reach = { near: 0.72, same: 1, far: 1.24 }[move.distance]
  const depth = Math.cos(turn) * Math.cos(tilt)
  const x = 160 + Math.sin(turn) * Math.cos(tilt) * 104 * reach
  const y = 78 + (depth * 30 - Math.sin(tilt) * 62) * reach
  const camera = (
    <g transform={`translate(${x} ${y}) scale(${0.85 + depth * 0.25})`}>
      <circle r="13" className="orbit-camera" />
      <path d="M-6 -4 H3 V4 H-6 Z M3 -1.5 L7 -4 V4 L3 1.5 Z" className="orbit-glyph" />
    </g>
  )
  return (
    <svg aria-hidden viewBox="0 0 320 160" className="studio-orbit">
      <ellipse cx="160" cy="78" rx={104 * reach} ry={30 * reach} className="orbit-ring" />
      {depth < 0 && camera}
      <line x1={x} y1={y} x2="160" y2="78" className="orbit-ray" />
      <image
        href={assetUrls.variant(assetId, 'thumb-256')}
        x="124"
        y="34"
        width="72"
        height="88"
        preserveAspectRatio="xMidYMid meet"
      />
      {depth >= 0 && camera}
    </svg>
  )
}
