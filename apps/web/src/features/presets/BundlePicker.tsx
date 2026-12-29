import {
  BUNDLE_KEYS,
  type BundleSettings,
  bundleDesign,
  type CreativeDesign,
  type CreativePreset,
  designSubset,
  type DesignKey,
  slotsFor,
  VISUAL_KEYS,
} from '@plein/nodes'
import { useState } from 'react'
import { useCatalog } from '../../stores/catalog'
import { useSession } from '../../stores/session'
import { Button } from '../../ui/Button'
import { bundleModels, LABELS, saveCombination, usePresets } from './catalog'
import { PresetSelect } from './PresetSelect'

export type BundleScope = 'studio' | 'image' | 'video'
const keysFor = (scope: BundleScope): DesignKey[] =>
  scope === 'studio'
    ? [...BUNDLE_KEYS.filter((key) => key !== 'camera.shot'), 'bundle']
    : [
        ...slotsFor(scope + '.generate'),
        ...VISUAL_KEYS,
        ...(scope === 'video' ? ['pacing' as const] : []),
        'bundle',
      ]

/** 仅保留当前入口实际会用的参数，预览和应用使用同一份结果。 */
export function bundleFor(
  scope: BundleScope,
  p: CreativePreset,
  presets: readonly CreativePreset[],
) {
  const design = designSubset(bundleDesign(p, presets), keysFor(scope))
  const data = p.bundle!
  const aspectRatio =
    scope !== 'studio' || data.aspectRatio === '9:16' || data.aspectRatio === '16:9'
      ? data.aspectRatio
      : undefined
  const image = scope !== 'video' ? data.image : undefined
  const video = scope !== 'image' ? data.video : undefined
  const duration = video?.duration ?? design.pacing?.pacing?.shotSeconds
  const applied = [
    aspectRatio,
    ...BUNDLE_KEYS.flatMap((k) =>
      design[k] && (scope !== 'video' || k !== 'pacing')
        ? [LABELS[k] + ' · ' + design[k]!.title]
        : [],
    ),
    duration && duration + ' 秒',
    ...(
      [
        ['图片', image],
        ['视频', video],
      ] as const
    ).flatMap(([label, stage]) =>
      stage
        ? [
            stage.model && label + '模型 · ' + stage.model,
            stage.count && label + ' × ' + stage.count,
            stage.resolution && label + ' · ' + stage.resolution,
          ]
        : [],
    ),
    video?.audio === undefined ? '' : video.audio ? '开启原声' : '关闭原声',
    design.bundle?.images?.length && '组合参考图 × ' + design.bundle.images.length,
  ].filter(Boolean)
  const skipped = [
    ...BUNDLE_KEYS.filter((k) => data.picks[k] && !design[k]).map((k) => LABELS[k]),
    data.aspectRatio && !aspectRatio && '画幅',
    data.image && !image && '图片参数',
    data.video && !video && '视频参数',
  ].filter(Boolean)
  return { design, aspectRatio, image, video, duration, applied, skipped }
}
export type BundleApplication = ReturnType<typeof bundleFor>

/** 存入组合的是目录引用。删除过的旧项或插件条目不按名字猜测。 */
export function captureDesign(
  design: CreativeDesign,
  presets: readonly CreativePreset[],
): BundleSettings['picks'] {
  const picks: BundleSettings['picks'] = {}
  for (const key of BUNDLE_KEYS) {
    const id = design[key]?.id
    if (id && presets.some((p) => p.kind === key && p.id === id)) picks[key] = id
  }
  return picks
}

export function BundlePicker({
  scope,
  disabled,
  onApply,
  capture,
  beforeManage,
  active,
}: {
  scope: BundleScope
  disabled?: boolean
  onApply(value: BundleApplication): void
  capture?(): { bundle: BundleSettings; images?: string[] }
  beforeManage?(): void
  active?: CreativeDesign['bundle']
}) {
  const presets = usePresets()
  const providers = useCatalog((state) => state.catalog?.providers)
  const viewer = useSession((s) => s.info?.principal?.role === 'viewer')
  const [id, setId] = useState('')
  const p = presets.find((item) => item.id === id && item.kind === 'bundle')
  const ready = p ? bundleFor(scope, p, presets) : undefined
  const unavailable = (['image', 'video'] as const).filter((stage) => {
    const model = ready?.[stage]?.model
    return model && !bundleModels(providers, stage).some((m) => m.value === model)
  })
  return (
    <section className="flex min-w-0 flex-col gap-related" aria-label="创作参数组合">
      <div className="flex flex-wrap items-center justify-between gap-tight">
        <span className="text-sm font-medium">创作参数组合</span>
        {capture && !viewer && (
          <Button
            size="sm"
            variant="quiet"
            disabled={disabled}
            onClick={() => {
              const { bundle, images } = capture()
              beforeManage?.()
              saveCombination(bundle, images)
            }}
          >
            存为组合
          </Button>
        )}
      </div>
      <PresetSelect
        kind="bundle"
        label="选择创作参数组合"
        placeholder="选择组合"
        disabled={disabled}
        selected={p}
        onChange={(p) => setId(p?.id ?? '')}
        beforeManage={beforeManage}
      />
      {ready && p ? (
        <>
          {p.template && <p className="ui-help">{p.template}</p>}
          <p className="text-xs leading-relaxed break-words text-ink-muted">
            {ready.applied.join('、') || '此组合没有适用于当前入口的参数'}
          </p>
          {ready.skipped.length > 0 && (
            <p className="ui-help">当前入口跳过{ready.skipped.join('、')}</p>
          )}
          {unavailable.length > 0 && (
            <p role="alert" className="text-xs text-danger">
              组合中的{unavailable.map((stage) => (stage === 'image' ? '图片' : '视频')).join('、')}
              模型不可用，请启用模型或编辑组合。
            </p>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled || !ready.applied.length || !!unavailable.length}
            onClick={() => {
              onApply(ready)
              setId('')
            }}
          >
            套用组合
          </Button>
        </>
      ) : (
        active && <p className="ui-help">上次套用 · {active.title}</p>
      )}
    </section>
  )
}
