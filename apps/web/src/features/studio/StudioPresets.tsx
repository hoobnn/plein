import {
  BUNDLE_KEYS,
  type BundleSettings,
  type CreativeDesign,
  mergeDesign,
  samePresetImages,
} from '@plein/nodes'
import { type BundleApplication, BundlePicker, captureDesign } from '../presets/BundlePicker'
import { usePresets } from '../presets/catalog'
import { DesignFields } from '../presets/PresetSelect'
import type { FilmSettings, StageParams } from './settings'

export interface ShotDefaults {
  creativeDefaults?: CreativeDesign
  defaultDuration?: number
}

const keys = BUNDLE_KEYS.filter((k) => k !== 'style' && k !== 'camera.shot')

function captureStage(value?: StageParams) {
  if (!value) return
  const result = {
    ...(typeof value.model === 'string' && value.model && { model: value.model }),
    ...(typeof value.resolution === 'string' &&
      value.resolution && { resolution: value.resolution }),
    ...(typeof value.count === 'number' && { count: value.count }),
  }
  return Object.keys(result).length ? result : undefined
}

/** 时长归分镜管理，模型、分辨率、原声和数量沿用现有的全片生成设置。 */
export function withGenerationSettings(
  settings: FilmSettings,
  bundle: BundleApplication,
): FilmSettings {
  const next = { ...settings }
  if (bundle.image) next.image = { ...settings.image, ...bundle.image }
  if (bundle.video) {
    const { duration: _duration, ...video } = bundle.video
    if (Object.keys(video).length) next.video = { ...settings.video, ...video }
  }
  return next
}

export function StudioPresets({
  aspect,
  look,
  images,
  settings,
  design,
  duration,
  disabled,
  existing,
  onChange,
}: {
  aspect: '9:16' | '16:9'
  look: string
  images?: string[]
  settings: FilmSettings
  design: CreativeDesign
  duration?: number
  disabled?: boolean
  existing?: number
  onChange(patch: ShotDefaults, combination?: BundleApplication): void
}) {
  const items = usePresets()
  const capture = () => {
    const picks = captureDesign(design, items)
    const style = items.find(
      (p) => p.kind === 'style' && p.template === look && samePresetImages(images, p.images),
    )
    if (style) picks.style = style.id
    const video = {
      ...captureStage(settings.video),
      ...(typeof settings.video?.audio === 'boolean' && { audio: settings.video.audio }),
      ...(duration && { duration }),
    }
    const bundle: BundleSettings = {
      picks,
      aspectRatio: aspect,
      image: captureStage(settings.image),
      video: Object.keys(video).length ? video : undefined,
    }
    return { bundle, images: design.bundle?.images }
  }
  const active = keys.filter((key) => design[key]).length
  return (
    <div className="flex min-w-0 flex-col gap-related">
      <BundlePicker
        scope="studio"
        disabled={disabled}
        active={design.bundle}
        capture={capture}
        onApply={(bundle) => {
          const { style: _style, ...defaults } = bundle.design
          onChange(
            {
              creativeDefaults: mergeDesign(design, defaults),
              defaultDuration: bundle.video?.duration ?? (defaults.pacing ? undefined : duration),
            },
            bundle,
          )
        }}
      />
      {!!existing && (
        <p className="ui-help">
          套用组合会更新本分镜表的 {existing} 镜和新镜头默认值，保留台词与已生成结果。
        </p>
      )}
      <details className="studio-more">
        <summary>新镜头设定{active ? ' · ' + active : ''}</summary>
        <div className="mt-block grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-block">
          <p className="ui-help col-span-full">
            单项选择用于新镜头和重新拆分。已有镜头可以在画面或视频页多选修改。
          </p>
          {duration && (
            <p className="ui-help col-span-full">每镜 {duration} 秒，选择剪辑节奏可更换。</p>
          )}
          <DesignFields
            keys={keys}
            design={design}
            disabled={disabled}
            onChange={(key, p) =>
              onChange({
                creativeDefaults: mergeDesign(design, { [key]: p }),
                defaultDuration: key === 'pacing' ? undefined : duration,
              })
            }
          />
        </div>
      </details>
    </div>
  )
}
