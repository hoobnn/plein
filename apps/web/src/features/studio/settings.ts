import type { Engine } from '@plein/canvas-core'
import { type CanvasElement, inputEdges } from '@plein/doc'
import type { ModelInfo } from '@plein/plugin-sdk'
import { optionRecord } from '../generator/modelOptions'
import type { ShotSource } from '../storyboard/model'
import { scriptsOf } from './model'
import type { Stage } from './store'

/** 生成设置：模型、分辨率、画质等。全片保持一致，单个镜头可以单独调整。 */

export type StageParams = Record<string, unknown>
export type FilmSettings = Partial<Record<Stage, StageParams>>

/** 还没有镜头时，设置先记在剧本上 */
export const FILM_SETTINGS = 'studioSettings'

export const filmSettings = (engine: Engine): FilmSettings =>
  scriptsOf(engine)
    .map((script) => script.params?.[FILM_SETTINGS] as FilmSettings | undefined)
    .find(Boolean) ?? {}

const KEYS = ['model', 'resolution', 'audio', 'options'] as const

export const pickSettings = (params: StageParams | undefined): StageParams =>
  Object.fromEntries(
    KEYS.flatMap((key) => (params?.[key] === undefined ? [] : [[key, params[key]]])),
  )

/** 新镜头优先沿用同一分镜表的设置，其次用本剧本明确选过的参数。 */
export function inheritedSettings(
  engine: Engine,
  stage: Stage,
  except: ReadonlySet<string>,
  boardId?: string,
) {
  let sibling: CanvasElement | undefined
  let legacy: CanvasElement | undefined
  let fallback: CanvasElement | undefined
  for (const el of engine.doc.elements()) {
    const source = el.params?.source as ShotSource | undefined
    if (source?.role !== stage || source.detached || except.has(el.id)) continue
    if (!boardId || source.storyboard === boardId) sibling = el
    else if (!source.storyboard) legacy = el
    else fallback = el
  }
  const script = boardId && inputEdges(engine.doc, boardId, 'script')[0]?.from[0]
  const local = script
    ? (engine.doc.get(script)?.params?.[FILM_SETTINGS] as FilmSettings | undefined)?.[stage]
    : undefined
  // 只选了数量、原声等部分参数时仍可沿用原模型。指定了模型则不混入另一表的模型选项。
  const settings =
    sibling || legacy
      ? pickSettings((sibling ?? legacy)?.params)
      : {
          ...(!local?.model && pickSettings(fallback?.params ?? filmSettings(engine)[stage])),
          ...pickSettings(local),
        }
  // 数量影响生成费用，只跟随当前剧本明确选用的组合，不沿用单镜修改，也不传给主体图或续集。
  return typeof local?.count === 'number' ? { ...settings, count: local.count } : settings
}

export const QUALITY: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
}

type Model = Pick<ModelInfo, 'limits' | 'optionsSchema'>
type SizeField = { 'x-aspectRatioSizes'?: Record<string, string> }

const LONG_EDGE = { '2K': 2048, '4K': 3840 } as const
export type SizeTier = keyof typeof LONG_EDGE

const sizeField = (model: Model | undefined) =>
  (model?.optionsSchema as { properties?: { size?: SizeField } } | undefined)?.properties?.size

/** 按像素尺寸出图的模型换算成 2K / 4K 两档；有自己的分辨率档位的模型不需要 */
export function sizeTiers(model: Model | undefined): SizeTier[] {
  const custom = model?.limits?.customSize
  const max = custom ? custom.max : undefined
  if (!max || model?.limits?.resolutions?.length || !sizeField(model)?.['x-aspectRatioSizes'])
    return []
  return (['2K', '4K'] as const).filter((tier) => LONG_EDGE[tier] <= max)
}

export const defaultSize = (model: Model | undefined, ratio: string) =>
  sizeField(model)?.['x-aspectRatioSizes']?.[ratio]?.replace('x', '×')

export function sizeFor(model: Model, ratio: string, tier: SizeTier) {
  const [w = 1, h = 1] = ratio.split(':').map(Number)
  const custom = model.limits?.customSize
  const step = (custom && custom.multiple) || 16
  const round = (value: number) => Math.max(step, Math.floor(value / step) * step)
  let long: number = LONG_EDGE[tier]
  const short = () => (long * Math.min(w, h)) / Math.max(w, h)
  const most = model.limits?.image?.size?.maxPixels ?? Infinity
  if (long * short() > most) long = Math.sqrt((most * Math.max(w, h)) / Math.min(w, h))
  const [a, b] = [round(long), round(short())]
  return w >= h ? `${a}x${b}` : `${b}x${a}`
}

export const tierOf = (size: unknown): SizeTier | '' => {
  if (typeof size !== 'string' || !/^\d+x\d+$/.test(size)) return ''
  const [w = 0, h = 0] = size.split('x').map(Number)
  return w * h > 4_500_000 ? '4K' : '2K'
}

/** 换画幅后按同一档位重新换算像素尺寸 */
export function refitSize(params: StageParams, model: Model | undefined, ratio: string) {
  const ref = String(params.model ?? '')
  const options = optionRecord(params.options)
  const own = optionRecord(options[ref])
  const tier = tierOf(own.size)
  if (!model || !tier) return params
  return {
    ...params,
    options: { ...options, [ref]: { ...own, size: sizeFor(model, ratio, tier) } },
  }
}
