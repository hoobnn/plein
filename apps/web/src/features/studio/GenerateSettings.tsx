import type { Engine } from '@plein/canvas-core'
import { constrainFields, selectedModel } from '../../canvas/modelParams'
import { aspectKey, type FieldSchema, fieldsOf, findNode, promptKey } from '../../canvas/nodes'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import type { ObjectSchema } from '../../ui/SchemaForm'
import { ModelPicker } from '../generator/ModelPicker'
import { optionRecord, replaceModelOptions } from '../generator/modelOptions'
import { ParamsPill } from '../generator/ParamsPill'
import { setMainAspect } from './film'
import type { StudioShot } from './model'
import {
  defaultSize,
  pickSettings,
  QUALITY,
  sizeFor,
  type SizeTier,
  sizeTiers,
  type StageParams,
  tierOf,
} from './settings'
import { setShotParams } from './shots'
import type { Stage } from './store'

/** 与出片无关或只在画布上才用得到的模型参数 */
const HIDDEN_OPTIONS = new Set([
  'size',
  'quality',
  'encrypted_edit_state',
  'return_edit_state',
  'frame_count',
  'frame_duration_ms',
  'svg',
  'markup',
  'safety_identifier',
  'output_format',
  'output_compression',
  'background',
  'return_last_frame',
])

const SIZE = 'studio:size'
const QUALITY_KEY = 'studio:quality'

/** 一个阶段的模型和参数：只列影响成片的几项，其余收在「更多参数」。 */
export function StageSettings({
  stage,
  value,
  ratio: framing,
  fixedRatio = false,
  onChange,
}: {
  stage: Stage
  value: StageParams
  ratio?: string
  /** 画幅由别处决定，这里不给改 */
  fixedRatio?: boolean
  onChange(what: string, patch: StageParams): void
}) {
  const catalog = useCatalog((s) => s.catalog)
  const info = findNode(catalog, stage === 'image' ? 'plein/image' : 'plein/video')
  if (!info) return null
  const ratioKey = aspectKey(info)
  const model = String(value.model ?? info.defaults.model ?? '')
  const params: StageParams = {
    ...info.defaults,
    ...(ratioKey && framing ? { [ratioKey]: framing } : {}),
    ...value,
    model,
  }
  const picked = selectedModel(catalog, info, params)
  const optionsKey = fieldsOf(info).find(([, field]) => field.widget === 'modelOptions')?.[0]
  const all = optionsKey ? params[optionsKey] : undefined
  const own = optionRecord(optionRecord(all)[model])
  const { size, ...sizeless } = own
  const fields = constrainFields(
    info,
    fieldsOf(info).filter(([, field]) => field.widget !== 'hidden'),
    picked?.info.limits,
    // 像素尺寸由下面的分辨率档位管理，不因此隐藏画幅
    optionsKey ? { ...params, [optionsKey]: { ...optionRecord(all), [model]: sizeless } } : params,
    0,
    picked?.info,
  )
  const main = fields.filter(
    ([key, field]) =>
      (key === ratioKey && !fixedRatio) ||
      field.widget === 'resolution' ||
      field.widget === 'audio',
  )
  const ratio = String((ratioKey && params[ratioKey]) || framing || '16:9')
  const schema = picked?.info.optionsSchema as ObjectSchema | undefined
  const tiers = stage === 'image' ? sizeTiers(picked?.info) : []
  const quality = schema?.properties?.quality as FieldSchema | undefined
  const extra: Array<[string, FieldSchema]> = [
    ...(tiers.length
      ? [
          [
            SIZE,
            {
              title: '分辨率',
              enum: ['', ...tiers],
              description: `标准为 ${defaultSize(picked?.info, ratio) ?? '模型默认尺寸'}`,
              labels: { '': '标准' },
            },
          ] as [string, FieldSchema],
        ]
      : []),
    ...(quality?.enum
      ? [
          [
            QUALITY_KEY,
            {
              title: '画质',
              enum: ['', ...quality.enum.filter((item) => item !== 'auto')],
              labels: { '': '自动', ...QUALITY },
            },
          ] as [string, FieldSchema],
        ]
      : []),
  ]
  const rest = Object.fromEntries(
    fields.filter(
      ([key, field]) =>
        !main.some(([k]) => k === key) &&
        key !== ratioKey &&
        key !== 'duration' &&
        key !== promptKey(info) &&
        !['model', 'videoMode'].includes(field.widget ?? ''),
    ),
  )
  const setOptions = (what: string, next: Record<string, unknown>) => {
    if (optionsKey) onChange(what, { [optionsKey]: replaceModelOptions(all, model, next) })
  }
  const visible = Object.fromEntries(
    Object.entries(schema?.properties ?? {}).filter(
      ([key, field]) =>
        !HIDDEN_OPTIONS.has(key) && field.type !== 'object' && field.type !== 'array',
    ),
  )
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ModelPicker
        value={model}
        node={info}
        catalog={catalog}
        onChange={(next) => onChange('模型', { model: next })}
      />
      <ParamsPill
        fields={[...main, ...extra]}
        rest={rest}
        params={{
          ...params,
          [SIZE]: tierOf(size),
          [QUALITY_KEY]: own.quality === 'auto' ? '' : (own.quality ?? ''),
        }}
        aspect={fixedRatio ? undefined : ratioKey}
        options={
          optionsKey && Object.keys(visible).length
            ? {
                title: picked!.info.title,
                schema: { properties: visible },
                value: own,
                onChange: (next) =>
                  // 「恢复默认」只清这里看得到的几项
                  setOptions(
                    '参数',
                    Object.keys(next).length
                      ? next
                      : Object.fromEntries(Object.entries(own).filter(([key]) => !visible[key])),
                  ),
              }
            : undefined
        }
        onChange={(key, next) => {
          if (key === SIZE) {
            setOptions('分辨率', {
              ...sizeless,
              ...(next && picked ? { size: sizeFor(picked.info, ratio, next as SizeTier) } : {}),
            })
          } else if (key === QUALITY_KEY) {
            const { quality: _old, ...others } = own
            setOptions('画质', { ...others, ...(next ? { quality: next } : {}) })
          } else
            onChange((fields.find(([k]) => k === key)?.[1].title ?? '参数').replace(/（.*）/, ''), {
              [key]: next,
            })
        }}
      />
    </div>
  )
}

/** 所选镜头的生成设置；与其他镜头不一致时可以一次套到全片。 */
export function GenerateSettings({
  engine,
  shots,
  all,
  stage,
}: {
  engine: Engine
  shots: StudioShot[]
  all: StudioShot[]
  stage: Stage
}) {
  const first = shots[0]
  if (!first || engine.doc.readOnly) return null
  const framing = String(engine.doc.get(first.boardId)?.params?.aspectRatio ?? '') || undefined
  const read = (shot: StudioShot) =>
    JSON.stringify([pickSettings(shot[stage]?.params), shot[stage]?.params?.aspectRatio ?? framing])
  const own = first[stage]?.params ?? {}
  const mixed = shots.some((shot) => read(shot) !== read(first))
  const others = all.filter((shot) => read(shot) !== read(first))
  const apply = () => {
    const ratio = own.aspectRatio ?? framing
    setShotParams(engine, all, stage, {
      ...pickSettings(own),
      ...(ratio ? { aspectRatio: ratio } : {}),
    })
    if (typeof ratio === 'string')
      setMainAspect(engine, [...new Set(all.map((shot) => shot.boardId))], ratio)
  }
  return (
    <section aria-label="生成设置">
      <h3 className="studio-label">生成设置</h3>
      {mixed && <p className="pb-2 text-xs text-ink-subtle">所选镜头设置不同，修改后统一</p>}
      <StageSettings
        stage={stage}
        value={own}
        ratio={framing}
        onChange={(_what, patch) => setShotParams(engine, shots, stage, patch)}
      />
      {all.length > shots.length && others.length > 0 && !mixed && (
        <Button variant="quiet" size="sm" className="mt-1" onClick={apply}>
          应用到全部 {all.length} 个镜头
        </Button>
      )}
    </section>
  )
}
