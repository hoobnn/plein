import {
  CAMERA_PARTS,
  cameraLabel,
  type CameraPart,
  type CameraPicks,
  type DirectionImages,
  samePresetImages,
  composeCamera,
  type CameraParts,
  type PresetKind,
  parseCamera,
  type Shot,
  SHOT_SIZES,
  type CreativePreset,
} from '@plein/nodes'
import { type ReactNode, useMemo, useState } from 'react'
import { Button } from '../../ui/Button'
import { Icon, type IconName } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { PresetCover } from '../presets/PresetCover'
import { managePresets, usePresets } from '../presets/catalog'
import { CameraPreview, PalettePreview, PresetPreview, SizePreview } from './Previews'
import type { Stage } from './store'

type Key =
  | 'shotSize'
  | 'cameraAngle'
  | 'cameraMotion'
  | 'camera'
  | 'lighting'
  | 'palette'
  | 'emotion'
export type Directions = Partial<Pick<Shot, Key | 'directionImages'>>

interface Option {
  id: string
  label: string
  value: string
  images?: string[]
  preview?: ReactNode
}

interface DirectionField {
  key: Key
  label: string
  icon: IconName
  hint: string
  preset?: PresetKind
}
const FIELDS: DirectionField[] = [
  { key: 'shotSize', label: '景别', icon: 'frame', hint: '' },
  {
    key: 'cameraAngle',
    label: '角度',
    icon: 'video',
    hint: '机位高度与视角',
    preset: 'camera.angle',
  },
  {
    key: 'cameraMotion',
    label: '运镜',
    icon: 'video',
    hint: '例如：先固定两秒，再缓慢推近到手部',
    preset: 'camera.move',
  },
  {
    key: 'camera',
    label: '摄影机',
    icon: 'video',
    hint: '其他要求，例如：轻微暗角',
    preset: 'body',
  },
  { key: 'lighting', label: '光影', icon: 'sun', hint: '光线方向与氛围', preset: 'camera.light' },
  {
    key: 'palette',
    label: '配色',
    icon: 'palette',
    hint: '例如：灰绿与砖红，低饱和',
    preset: 'palette',
  },
  {
    key: 'emotion',
    label: '情绪',
    icon: 'expression',
    hint: '同时影响配音语气',
    preset: 'emotion',
  },
]

/** 多选时，文字和对应图片都一致才显示为同一个选项。 */
export function commonDirections(shots: readonly Shot[], parts: CameraParts = CAMERA_PARTS) {
  const first = shots[0]
  const directionImages: DirectionImages = {}
  const mixedParts = new Set<CameraPart>()
  const value: Directions & { mixedParts: Set<CameraPart> } = { directionImages, mixedParts }
  if (!first) return value
  for (const { key } of FIELDS) {
    if (key === 'camera') continue
    if (!shots.every((shot) => (shot[key] ?? '') === (first[key] ?? ''))) continue
    if (key === 'shotSize') {
      value.shotSize = first.shotSize
      continue
    }
    const ids = first.directionImages?.[key]
    if (!shots.every((shot) => samePresetImages(shot.directionImages?.[key], ids))) continue
    value[key] = first[key] ?? ''
    if (ids?.length) directionImages[key] = ids
  }
  // 摄影机用同一句文字保存四个独立选项，不能因其中一项不同隐藏其他共同值。
  const cameras = shots.map((shot) => parseCamera(shot.camera ?? '', parts))
  const common = cameras[0]!
  const picks: CameraPicks = {}
  for (const { key } of parts) {
    const ids = first.directionImages?.[key]
    if (
      !cameras.every(
        (item, i) =>
          item.picks[key] === common.picks[key] &&
          samePresetImages(shots[i]!.directionImages?.[key], ids),
      )
    ) {
      mixedParts.add(key)
      continue
    }
    picks[key] = common.picks[key]
    if (ids?.length) directionImages[key] = ids
  }
  const sameRest = cameras.every((item) => item.rest === common.rest)
  const text = composeCamera(picks, sameRest ? common.rest : '', parts)
  if (text || (!mixedParts.size && sameRest)) value.camera = text
  return value
}

function optionsFor(field: DirectionField, presets: readonly CreativePreset[]): Option[] {
  if (field.key === 'shotSize')
    return SHOT_SIZES.map((size) => ({
      id: size,
      label: size,
      value: size,
      preview: <SizePreview size={size} />,
    }))
  if (field.key === 'camera') return []
  return presets
    .filter((p) => p.kind === field.preset)
    .map((p) => ({
      id: p.id,
      label: p.title,
      value: p.template,
      images: p.images,
      preview: p.images?.[0] ? (
        <PresetCover id={p.images[0]} />
      ) : p.colors ? (
        <PalettePreview colors={p.colors} />
      ) : p.id.startsWith('plein/') && p.kind !== 'emotion' && p.kind !== 'palette' ? (
        <PresetPreview id={p.id} />
      ) : null,
    }))
}

export function cameraParts(presets: readonly CreativePreset[]): CameraParts {
  return CAMERA_PARTS.map(({ key, label }) => ({
    key,
    label,
    options: presets
      .filter((p) => p.kind === key)
      .map((p) => ({
        id: p.id.replace('plein/' + key + '-', ''),
        label: p.title,
        value: p.template,
        images: p.images,
      })),
  }))
}

/** 镜头列表里的一行拍法：景别和运镜 */
export function shotLine(
  shot: Pick<Shot, 'shotSize' | 'cameraMotion' | 'cuts' | 'directionImages'>,
  moves: readonly CreativePreset[],
) {
  if ((shot.cuts?.length ?? 0) > 1) return `${shot.cuts!.length} 个分段`
  const move = shot.cameraMotion?.trim()
  return [
    shot.shotSize,
    move &&
      (moves.find(
        (p) =>
          p.template === move && samePresetImages(p.images, shot.directionImages?.cameraMotion),
      )?.title ??
        move),
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * 镜头语言：每一项都直接列出来，带示意图，点开挑或自己写。
 * 没选的写「自动」，由模型决定；拆镜头时模型填过的照样显示，用户知道画面为什么是这样。
 */
export function Directing({
  stage,
  value: selection,
  segmented = false,
  readOnly,
  total = 0,
  onChange,
  onApplyAll,
}: {
  /** 画面是静止的，不谈运镜 */
  stage: Stage
  /** 多选时只展示共同设置，改动逐镜合并。 */
  value: Shot | Shot[]
  /** 已拆成分段：景别和运镜在各分段里设 */
  segmented?: boolean
  readOnly: boolean
  /** 全片镜头数，用在「应用到全部」上 */
  total?: number
  onChange(patch: Directions | ((shot: Shot) => Directions)): void
  /** 把这一项用到全片 */
  onApplyAll?(patch: Directions): void
}) {
  const [open, setOpen] = useState<{ key: Key; anchor: HTMLElement } | null>(null)
  const presets = usePresets()
  const { options, parts } = useMemo(
    () => ({
      options: FIELDS.map((field) => ({ ...field, options: optionsFor(field, presets) })),
      parts: cameraParts(presets),
    }),
    [presets],
  )
  const mixed = Array.isArray(selection)
  const value = useMemo(
    () => (Array.isArray(selection) ? commonDirections(selection, parts) : selection),
    [selection, parts],
  )
  const fields = options.filter((field) =>
    segmented
      ? field.key !== 'cameraMotion' && field.key !== 'shotSize'
      : stage === 'video' || field.key !== 'cameraMotion',
  )
  const field = open && fields.find((item) => item.key === open.key)
  const custom = field && field.key !== 'camera' ? value[field.key]?.trim() : undefined
  const manage = (template?: string) => {
    if (field?.preset)
      managePresets(field.preset, template, template ? currentImages(field.key) : undefined)
    setOpen(null)
  }
  const currentImages = (key: Key) =>
    key === 'shotSize' || key === 'camera' ? undefined : value.directionImages?.[key]
  const change = (key: Key, text: string, images?: string[]) =>
    onChange({
      [key]: text,
      ...(key === 'shotSize' ? {} : { directionImages: key === 'camera' ? {} : { [key]: images } }),
    } as Directions)
  const matches = (key: Key, option: Option) => {
    const text = value[key]?.trim()
    return (
      !!text &&
      (option.value === text || option.label === text) &&
      samePresetImages(option.images, currentImages(key))
    )
  }
  return (
    <section aria-label="镜头语言">
      <h3 className="studio-label">镜头语言</h3>
      <div className="studio-directions">
        {fields.map((item) => {
          const text = value[item.key]?.trim() ?? ''
          const picked = item.options.find((option) => matches(item.key, option))
          const image =
            item.key === 'camera'
              ? CAMERA_PARTS.map((part) => value.directionImages?.[part.key]?.[0]).find(Boolean)
              : currentImages(item.key)?.[0]
          const shown = item.key === 'camera' ? cameraLabel(text, parts) : (picked?.label ?? text)
          return (
            <button
              key={item.key}
              type="button"
              className="studio-direction"
              aria-label={`${item.label}：${shown || (mixed && value[item.key] === undefined ? '多个值' : '自动')}`}
              aria-expanded={open?.key === item.key}
              data-set={!!text || undefined}
              disabled={readOnly}
              title={text || undefined}
              onClick={(event) =>
                setOpen(
                  open?.key === item.key ? null : { key: item.key, anchor: event.currentTarget },
                )
              }
            >
              <span className="studio-direction-art">
                {image ? (
                  <PresetCover id={image} />
                ) : item.key === 'camera' && text ? (
                  <CameraPreview value={text} parts={parts} />
                ) : (
                  (picked?.preview ?? <Icon name={item.icon} size={16} />)
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-ink-subtle">{item.label}</span>
                <span className="block truncate">
                  {shown || (mixed && value[item.key] === undefined ? '多个值' : '自动')}
                </span>
              </span>
            </button>
          )
        })}
      </div>
      <AnimatePresence>
        {open && field && (
          <Popover
            key={field.key}
            anchor={open.anchor}
            placement="below"
            label={field.label}
            width={field.key === 'camera' ? 440 : field.key === 'emotion' ? 320 : 380}
            initialFocus={false}
            onClose={() => setOpen(null)}
          >
            {field.key === 'camera' ? (
              <CameraPicker
                parts={parts}
                value={value.camera ?? ''}
                hint={field.hint}
                images={value.directionImages}
                mixedParts={'mixedParts' in value ? value.mixedParts : undefined}
                onChange={onChange}
              />
            ) : (
              <>
                {field.key !== 'shotSize' && (
                  <OwnWords
                    label={`自定义${field.label}`}
                    hint={field.hint}
                    value={value[field.key] ?? ''}
                    onChange={(text) =>
                      change(field.key, text, text ? currentImages(field.key) : undefined)
                    }
                  />
                )}
                <div className="studio-options" data-plain={field.key === 'emotion' || undefined}>
                  {field.options.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      className="studio-option"
                      aria-pressed={matches(field.key, option)}
                      title={option.value}
                      onClick={() => {
                        change(field.key, option.value, option.images)
                        setOpen(null)
                      }}
                    >
                      {option.preview && (
                        <span className="studio-option-art">{option.preview}</span>
                      )}
                      <span className="w-full truncate">{option.label}</span>
                    </button>
                  ))}
                </div>{' '}
              </>
            )}
            <footer className="studio-options-foot">
              {field.key !== 'shotSize' && (
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={!value[field.key]}
                  onClick={() => {
                    change(field.key, '')
                    setOpen(null)
                  }}
                >
                  恢复自动
                </Button>
              )}
              {field.preset && (
                <>
                  {custom && !field.options.some((option) => matches(field.key, option)) && (
                    <Button variant="quiet" size="sm" onClick={() => manage(custom)}>
                      存为预设
                    </Button>
                  )}
                  <Button variant="quiet" size="sm" onClick={() => manage()}>
                    管理预设
                  </Button>
                </>
              )}
              <span className="flex-1" />
              {onApplyAll && total > 1 && (
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={() => {
                    onApplyAll({
                      [field.key]: value[field.key] ?? '',
                      directionImages: value.directionImages ?? {},
                    } as Directions)
                    setOpen(null)
                  }}
                >
                  应用到全部 {total} 个镜头
                </Button>
              )}
            </footer>
          </Popover>
        )}
      </AnimatePresence>
    </section>
  )
}

/** 机身、镜头、焦距、光圈各选一项，上面的示意图跟着变 */
function CameraPicker({
  parts,
  images,
  mixedParts,
  value,
  hint,
  onChange,
}: {
  parts: CameraParts
  images?: DirectionImages
  value: string
  hint: string
  mixedParts?: ReadonlySet<CameraPart>
  onChange(edit: (shot: Shot) => Directions): void
}) {
  const { picks, rest } = parseCamera(value, parts)
  const pick = (part: CameraPart, id: string | undefined, refs?: string[]) =>
    onChange((shot) => {
      const current = parseCamera(shot.camera ?? '', parts)
      return {
        camera: composeCamera({ ...current.picks, [part]: id }, current.rest, parts),
        directionImages: { ...shot.directionImages, [part]: refs },
      }
    })
  return (
    <>
      <div className="studio-camera-stage">
        <CameraPreview value={value} parts={parts} />
      </div>
      <div className="studio-camera-parts">
        {parts.map((part) => (
          <div key={part.key} role="radiogroup" aria-label={part.label}>
            <span className="studio-label">
              {part.label}
              {mixedParts?.has(part.key) && ' · 多个值'}
            </span>
            {[
              { id: undefined, label: '自动', value: undefined, images: undefined },
              ...part.options,
            ].map((option) => (
              <button
                key={option.id ?? 'auto'}
                type="button"
                role="radio"
                aria-checked={
                  !mixedParts?.has(part.key) &&
                  picks[part.key] === option.id &&
                  samePresetImages(images?.[part.key], option.images)
                }
                title={option.value}
                onClick={() => pick(part.key, option.id, option.images)}
              >
                {option.images?.[0] && (
                  <PresetCover
                    id={option.images[0]}
                    className="mx-auto mb-1 h-6 w-full rounded-sm"
                  />
                )}
                <span className="block truncate">{option.label}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
      <OwnWords
        label="自定义摄影机"
        hint={hint}
        value={rest}
        onChange={(text) =>
          onChange((shot) => ({
            camera: composeCamera(parseCamera(shot.camera ?? '', parts).picks, text, parts),
            directionImages: shot.directionImages,
          }))
        }
      />
    </>
  )
}

function OwnWords({
  label,
  hint,
  value,
  onChange,
}: {
  label: string
  hint: string
  value: string
  onChange(value: string): void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      className="ui-input w-full flex-none"
      aria-label={label}
      placeholder={hint}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== null && draft.trim() !== value) onChange(draft.trim())
        setDraft(null)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') return
        event.stopPropagation()
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
      }}
    />
  )
}
