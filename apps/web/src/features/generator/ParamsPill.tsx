import { useState } from 'react'
import { parseAspect } from '@plein/doc'
import { aspectLabel, type FieldSchema } from '../../canvas/nodes'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Popover } from '../../ui/Popover'
import { AnimatePresence } from '../../ui/motion'
import { type ObjectSchema, SchemaForm } from '../../ui/SchemaForm'
import { Segmented } from '../../ui/Segmented'
import { Slider } from '../../ui/Slider'
import { AspectGlyph, AutoAspectGlyph } from './AspectGlyph'

/** 所选模型自带的参数，和通用参数一起放进「更多参数」 */
export interface ModelOptions {
  title: string
  schema: ObjectSchema
  value: Record<string, unknown>
  onChange(next: Record<string, unknown>): void
  readValue?(): Record<string, unknown>
}

/** 模型、枚举、音频开关和小范围整数放进参数胶囊，其余进“更多参数” */
export function isMainField(key: string, f: FieldSchema) {
  if (f.widget === 'model' || f.widget === 'audio' || f.enum) return true
  return f.type === 'integer' && (key === 'count' || key === 'duration')
}

/** 数量的单位：图片按张，视频按个 */
export const countUnit = (f: FieldSchema) => (f.title?.includes('张') ? '张' : '个')

/** 参数值的简写：画幅原样、张数“1 张”、时长“5s”；音频开关在摘要末尾画成图标 */
function shortValue(key: string, f: FieldSchema, v: unknown) {
  if (f.widget === 'resolution') return v ? String(v) : (f.labels?.[''] ?? '默认画质')
  if (f.widget === 'audio') return null
  if (v === undefined || v === '') return null
  if (key === 'count') return `${v} ${countUnit(f)}`
  if (key === 'duration') return `${v}s`
  if (f.title === '画质') return `${f.labels?.[String(v)] ?? v}画质`
  if (f.enum) return f.labels?.[String(v)] ?? aspectLabel(v)
  return `${f.title ?? key} ${v}`
}

/** 参数胶囊：一行摘要（16:9 · 1 张 · 5s），点开是可视化的参数面板 */
export function ParamsPill({
  fields,
  rest,
  params,
  readParams,
  aspect,
  options,
  fixed = [],
  lead,
  onChange,
}: {
  fields: Array<[string, FieldSchema]>
  rest: Record<string, FieldSchema>
  params: Record<string, unknown>
  readParams?(): Record<string, unknown>
  aspect?: string
  /** 不可调、但摘要里要写出来的值 */
  fixed?: string[]
  options?: ModelOptions
  /** 摘要最前面的内容，如配音的音色名 */
  lead?: React.ReactNode
  onChange(key: string, v: unknown): void
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [more, setMore] = useState(false)
  // 选项很多的节点（剪辑）只写核心项和改过的：一串「常规 · 弹出 · 无」看不出各是什么
  const crowded = fields.filter(([, f]) => f.enum).length > 3
  const changed = (k: string, f: FieldSchema) =>
    params[k] !== undefined && params[k] !== '' && params[k] !== f.default
  const named = (k: string, f: FieldSchema) =>
    changed(k, f) ? `${f.title ?? k} ${f.labels?.[String(params[k])] ?? params[k]}` : null
  const summary = [
    ...fields.map(([k, f]) =>
      crowded && f.enum && k !== aspect && k !== 'resolution'
        ? named(k, f)
        : shortValue(k, f, params[k]),
    ),
    ...fixed,
    // 收在「更多参数」里的数值（语速、放大倍数）改过才写出来
    ...Object.entries(rest).map(([k, f]) =>
      f.type === 'number' || f.type === 'integer' ? named(k, f) : null,
    ),
  ]
    .filter(Boolean)
    .join(' · ')
  const hasRest = Object.keys(rest).length > 0
  const audio = fields.find(([, f]) => f.widget === 'audio')
  const audioOn = audio ? (params[audio[0]] ?? audio[1].default) !== false : false
  // 画幅不能在这里改的节点（分镜）不画画幅图标
  const shape = aspect && fields.some(([k]) => k === aspect) ? params[aspect] : undefined
  const ratio = shape === undefined ? null : parseAspect(shape)
  return (
    <>
      <Button
        aria-label="参数"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        className="plein-generator-params ui-btn-menu min-w-0 max-w-full"
      >
        {ratio ? (
          <AspectGlyph ratio={ratio} size={16} />
        ) : shape === 'auto' ? (
          <AutoAspectGlyph size={16} />
        ) : (
          <Icon name="sliders" />
        )}
        <span
          title={summary || undefined}
          className="min-w-0 truncate text-left text-sm tabular-nums"
        >
          {lead}
          {lead && summary ? ' · ' : ''}
          {summary || (lead ? '' : '参数')}
        </span>
        {audio && (
          <span title={audioOn ? '生成音频' : '不生成音频'} className="flex items-center">
            <Icon name={audioOn ? 'sound' : 'mute'} size={14} />
          </span>
        )}
        <Icon name="chevronDown" size={14} />
      </Button>
      <AnimatePresence>
        {anchor && (
          <Popover anchor={anchor} onClose={() => setAnchor(null)} label="参数" width={392}>
            <div className="flex flex-col gap-block p-tight">
              {fields.map(([k, f]) => (
                <ParamControl
                  key={k}
                  name={k}
                  field={f}
                  value={params[k]}
                  aspect={k === aspect}
                  onChange={(v) => onChange(k, v)}
                />
              ))}
              {(hasRest || options) && (
                <div className="border-t border-line pt-3">
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setMore(!more)}
                      aria-expanded={more}
                      className="flex min-w-0 flex-1 items-center justify-between text-xs text-ink-muted transition-colors hover:text-ink"
                    >
                      更多参数
                      <span className={`transition-transform ${more ? 'rotate-180' : ''}`}>
                        <Icon name="chevronDown" size={14} />
                      </span>
                    </button>
                    {more && options && (
                      <Button
                        variant="secondary"
                        size="xs"
                        className="flex-none"
                        onClick={() => options.onChange({})}
                      >
                        恢复模型默认参数
                      </Button>
                    )}
                  </div>
                  {more && (
                    <div className="flex flex-col gap-3 pt-3">
                      {options && (
                        <SchemaForm
                          dense
                          schema={options.schema}
                          value={options.value}
                          readValue={options.readValue}
                          onChange={options.onChange}
                        />
                      )}
                      {hasRest && (
                        <SchemaForm
                          dense
                          schema={{ properties: rest }}
                          value={params}
                          readValue={readParams}
                          onChange={(next) => {
                            for (const k of Object.keys(rest))
                              if (next[k] !== params[k]) onChange(k, next[k])
                          }}
                        />
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}

/** 参数面板里的一个参数：画幅用形状按钮，少量选项用分段按钮，范围用滑块 */
function ParamControl({
  name,
  field,
  value,
  aspect,
  onChange,
}: {
  name: string
  field: FieldSchema
  value: unknown
  aspect: boolean
  onChange(v: unknown): void
}) {
  const label = field.title ?? name
  let control: React.ReactNode
  if (field.widget === 'audio') {
    const on = (value ?? field.default) !== false
    control = (
      <Segmented
        layout="block"
        label={label}
        value={on ? 'on' : 'off'}
        onChange={(v) => onChange(v === 'on')}
        options={[
          { value: 'on', icon: 'sound', label: '有声' },
          { value: 'off', icon: 'mute', label: '无声' },
        ]}
      />
    )
  } else if (field.enum) {
    const values = field.enum
    control = (
      <Segmented
        layout={aspect ? 'aspect' : 'block'}
        label={label}
        value={String(value ?? '')}
        options={values.map((o) => ({
          value: String(o),
          label: aspect ? aspectLabel(o) : (field.labels?.[String(o)] ?? (String(o) || '默认')),
          glyph: !aspect ? undefined : o === 'auto' ? (
            <AutoAspectGlyph size={20} />
          ) : (
            <AspectGlyph ratio={parseAspect(o) ?? 1} size={20} />
          ),
        }))}
        onChange={(key) => onChange(values.find((o) => String(o) === key))}
      />
    )
  } else {
    const min = field.minimum ?? 1
    const max = field.maximum ?? min + 9
    const n = Number(value ?? field.default ?? min)
    control =
      max - min <= 5 ? (
        <Segmented
          label={label}
          layout="block"
          value={String(n)}
          onChange={(v) => onChange(Number(v))}
          options={Array.from({ length: max - min + 1 }, (_, i) => ({
            value: String(min + i),
            label: String(min + i),
          }))}
        />
      ) : (
        <div className="flex items-center gap-3">
          <Slider
            aria-label={label}
            min={min}
            max={max}
            step={1}
            value={n}
            onValueChange={onChange}
            className="flex-1"
          />
          <span className="ui-chip w-14 justify-center tabular-nums">
            {n}
            {name === 'duration' ? ' 秒' : ''}
          </span>
        </div>
      )
  }
  return (
    <div className="ui-field">
      <span className="ui-section-title">{label.replace(/（.*）/, '')}</span>
      {control}
      {field.description && <span className="ui-help">{field.description}</span>}
    </div>
  )
}
