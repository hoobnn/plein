import {
  creativePresets,
  LINE_GAP,
  type PresetContent,
  type PresetKind,
  type BundleSettings,
} from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { useMemo } from 'react'
import { useCatalog } from '../../stores/catalog'

export const LABELS: Record<PresetKind, string> = {
  style: '画面风格',
  'camera.move': '运镜',
  'camera.shot': '景别',
  'camera.angle': '角度',
  'camera.light': '光影',
  palette: '配色',
  emotion: '情绪',
  body: '机身',
  lens: '镜头',
  focal: '焦距',
  aperture: '光圈',
  image: '图片配方',
  video: '视频配方',
  script: '剧本配方',
  music: '配乐风格',
  composition: '画面构图',
  material: '材质质感',
  weather: '天气',
  timeOfDay: '时间',
  era: '年代背景',
  wardrobe: '服装造型',
  action: '人物动作',
  transition: '转场',
  pacing: '剪辑节奏',
  speech: '配音风格',
  negative: '负面提示词',
  bundle: '创作参数组合',
}

export const GROUPS = {
  画面: ['style', 'composition', 'material', 'camera.light', 'palette', 'emotion', 'negative'],
  场景与人物: ['weather', 'timeOfDay', 'era', 'wardrobe', 'action'],
  镜头语言: ['camera.move', 'camera.angle', 'camera.shot'],
  摄影机: ['body', 'lens', 'focal', 'aperture'],
  剪辑与配音: ['transition', 'pacing', 'speech'],
  创作配方: ['image', 'video', 'script', 'music'],
  组合: ['bundle'],
} satisfies Record<string, PresetKind[]>

export interface PresetTarget {
  kind: PresetKind
  /** 从当前草稿另存时预填提示词。 */
  template?: string
  images?: string[]
  bundle?: BundleSettings
}

export function newPreset(target: PresetTarget): PresetContent {
  const { kind, template, images } = target
  const base = { kind, title: '', template: template ?? '', images }
  if (kind === 'bundle') return { ...base, bundle: target.bundle ?? { picks: {} } }
  if (kind === 'transition')
    return { ...base, transition: { transition: '叠化', transitionDuration: 0.5 } }
  if (kind === 'pacing') return { ...base, pacing: { shotSeconds: 5, speed: 1, lineGap: 0.25 } }
  if (kind === 'speech') return { ...base, speech: { speed: 1 } }
  return base
}

export function parameterSummary(p: PresetContent): string {
  if (p.transition)
    return p.transition.transition === '无'
      ? '硬切'
      : p.transition.transition + ' · ' + p.transition.transitionDuration + ' 秒'
  if (p.pacing)
    return (
      '每镜 ' +
      p.pacing.shotSeconds +
      ' 秒 · ' +
      p.pacing.speed +
      ' 倍速 · 句间 ' +
      p.pacing.lineGap +
      ' 秒'
    )
  if (p.speech) return '语速 ' + p.speech.speed + ' 倍'
  if (p.bundle) {
    const count = Object.values(p.bundle.picks).filter(Boolean).length
    return [
      p.bundle.aspectRatio,
      count && count + ' 项预设',
      p.bundle.image && '图片参数',
      p.bundle.video && '视频参数',
    ]
      .filter(Boolean)
      .join(' · ')
  }
  return ''
}

/** 按实际片段显示当前值，单独调过的片段不继续显示全片的旧节奏。 */
export function paceSummary(clips: readonly { speed?: number; lineGap?: number }[]) {
  const first = clips[0]
  if (!first) return ''
  const speed = first.speed ?? 1
  const gap = first.lineGap ?? LINE_GAP
  if (clips.some((c) => (c.speed ?? 1) !== speed || (c.lineGap ?? LINE_GAP) !== gap))
    return '各片段的倍速或对白间隔不同'
  return speed + ' 倍速 · 对白间隔 ' + gap + ' 秒'
}

export function bundleModels(providers: Catalog['providers'] = [], key: 'image' | 'video') {
  return providers
    .filter((p) => p.enabled)
    .flatMap((p) =>
      p.models
        .filter(
          (m) =>
            !m.agentOnly &&
            m.capabilities.includes(key === 'image' ? 'image.generate' : 'video.generate'),
        )
        .map((m) => ({
          value: p.id + ':' + m.id,
          label: p.title + ' · ' + m.title,
          limits: m.limits,
        })),
    )
}

export function saveCombination(bundle: BundleSettings, images?: string[]) {
  window.dispatchEvent(
    new CustomEvent('plein:open-settings', {
      detail: { section: 'presets', preset: { kind: 'bundle', template: '', bundle, images } },
    }),
  )
}

export function managePresets(kind: PresetKind, template?: string, images?: string[]) {
  window.dispatchEvent(
    new CustomEvent('plein:open-settings', {
      detail: { section: 'presets', preset: { kind, template, images } },
    }),
  )
}

/** UI 以相同的内置目录和服务端返回的个人变更构造选项，旧项目仍以写入时的文字为准。 */
export function usePresets() {
  const edits = useCatalog((s) => s.catalog?.presetEdits)
  return useMemo(() => creativePresets(edits), [edits])
}
