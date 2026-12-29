import type { Engine } from '@plein/canvas-core'
import { composingKey } from '@plein/canvas-core/keyboard'
import { type KeyboardEvent, type ReactNode, useState } from 'react'
import { openProviderSettings } from '../../canvas/runStatus'
import { switchMode } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Input } from '../../ui/Input'
import { withShortcut } from '../../ui/keys'
import { useLibrary } from '../library/store'
import { StageSettings } from './GenerateSettings'
import { goOn, type Idea, missingAbilities, plantIdea } from './guide'
import { lastFilm } from './known'
import { LookNotice, rejectsRealPeople, useVideoModel } from './LookNotice'
import { managePresets } from '../presets/catalog'
import { useLooks } from './looks'
import { LookSwatch } from './LookSwatch'
import { samePresetImages } from '@plein/nodes'
import type { FilmSettings } from './settings'
import { type ShotDefaults, StudioPresets, withGenerationSettings } from './StudioPresets'

const EXAMPLES = [
  '小猫第一次坐地铁，结果坐过了站',
  '外卖员在雨夜捡到一只会说话的狗',
  '奶奶的旧手机，突然收到三十年前的短信',
]

/** 先列最常用的几种，其余展开后选 */
const COMMON = ['plein/style-real', 'plein/style-3d', 'plein/style-watercolor', 'plein/style-anime']

const SHAPES = [
  { label: '竖屏', hint: '手机', value: '9:16' },
  { label: '横屏', hint: '电视、电脑', value: '16:9' },
] as const

const LENGTHS = [
  { label: '短', hint: '约 4 个镜头，30 秒', value: 4 },
  { label: '中等', hint: '约 8 个镜头，1 分钟', value: 8 },
  { label: '较长', hint: '约 12 个镜头，1 分半', value: 12 },
] as const

function Choice<T extends string | number>({
  label,
  value,
  options,
  wrap = false,
  more,
  onChange,
}: {
  label: string
  /** 选项多时按固定列宽折行 */
  wrap?: boolean
  value: T
  options: ReadonlyArray<{
    id?: string
    label: string
    hint?: string
    tone?: readonly string[]
    images?: readonly string[]
    description?: string
    value: NoInfer<T>
  }>
  /** 跟在选项后面的入口 */
  more?: ReactNode
  onChange(value: T): void
}) {
  const picked = options.findIndex((option) => option.value === value)
  // 单选组只占一个 Tab 位，组内用方向键切换
  const move = (event: KeyboardEvent<HTMLElement>, at: number) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    if (!step) return
    event.preventDefault()
    const next = (at + step + options.length) % options.length
    onChange(options[next]!.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role=radio]')[next]?.focus()
  }
  return (
    <div
      className="studio-choice"
      data-look={label === '画风' || undefined}
      data-wrap={wrap || undefined}
    >
      <span aria-hidden="true">{label}</span>
      <div role="radiogroup" aria-label={label}>
        {options.map((option, i) => (
          <button
            key={option.id ?? option.label}
            type="button"
            role="radio"
            aria-checked={i === picked}
            tabIndex={i === Math.max(0, picked) ? 0 : -1}
            title={
              label === '画风'
                ? option.label + ' · ' + (option.description ?? option.value)
                : undefined
            }
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => move(event, i)}
          >
            <LookSwatch tone={option.tone} images={option.images} />
            <span className="truncate">{option.label}</span>
            {option.hint && <small>{option.hint}</small>}
          </button>
        ))}
      </div>
      {more}
    </div>
  )
}

/** 空项目的第一页：说一句想拍什么，剩下的都有默认值。 */
export function IdeaStart({
  engine,
  aspect,
  onAspect,
  onWrite,
}: {
  engine: Engine
  aspect: Idea['aspectRatio']
  onAspect(value: Idea['aspectRatio']): void
  onWrite(): void
}) {
  const catalog = useCatalog((s) => s.catalog)
  const [text, setText] = useState('')
  const last = lastFilm(useLibrary((s) => s.projectId))
  const [chosenSettings, setSettings] = useState<FilmSettings | null>(null)
  const settings = chosenSettings ?? last.settings ?? {}
  const videoModel = useVideoModel(settings.video?.model)
  const looks = useLooks()
  const [chosenLook, setLook] = useState<{ text: string; images?: string[]; id?: string } | null>(
    null,
  )
  // 只按文字匹配会把一份副本的图片套给另一份；明确点选后按当时的图片和文字保留。
  const defaultLook = looks.find(
    (item) => item.id === (rejectsRealPeople(videoModel) ? 'plein/style-3d' : 'plein/style-real'),
  )!
  const look = chosenLook?.text ?? last.look ?? defaultLook.value
  const styleImages = chosenLook
    ? chosenLook.images
    : last.look
      ? last.styleImages
      : defaultLook.images
  const [allLooks, setAllLooks] = useState(false)
  const selectedLook = looks.find(
    (item) =>
      (!chosenLook?.id || chosenLook.id === item.id) &&
      item.value === look &&
      samePresetImages(item.images, styleImages),
  )
  const custom = !selectedLook
  const choices = looks
    .filter((item) => allLooks || COMMON.includes(item.id) || item === selectedLook)
    .map((item) => ({ ...item, description: item.value, value: item.id }))
  const customOption =
    custom && look.trim()
      ? [
          {
            id: 'current',
            label: '自定义',
            value: 'current',
            description: look,
            images: styleImages,
          },
        ]
      : []
  const [chosenShape, setShape] = useState<Idea['aspectRatio'] | null>(null)
  const shape = chosenShape ?? last.aspectRatio ?? aspect
  const [shotCount, setShotCount] = useState<number>(4)
  const [defaults, setDefaults] = useState<ShotDefaults>({})
  const seconds = defaults.defaultDuration ?? defaults.creativeDefaults?.pacing?.pacing?.shotSeconds
  const missing = missingAbilities(catalog)
  const readOnly = engine.doc.readOnly
  const begin = () => {
    if (!text.trim()) return
    onAspect(shape)
    plantIdea(
      engine,
      {
        text: text.trim(),
        ...defaults,
        look: look.trim(),
        ...(styleImages?.length ? { styleImages } : {}),
        aspectRatio: shape,
        shotCount,
      },
      settings,
    )
    goOn(engine, { step: 'write', ready: 0, total: 1, busy: false }, [], [], { ask: false })
  }
  return (
    <div className="studio-start ui-scrollbar">
      <form
        className="studio-idea"
        onSubmit={(event) => {
          event.preventDefault()
          begin()
        }}
      >
        <h1 className="text-xl font-medium">输入创意</h1>
        <div className="studio-idea-box">
          <textarea
            aria-label="创意"
            rows={3}
            value={text}
            readOnly={readOnly}
            placeholder="用一句话描述故事内容"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (
                event.key === 'Enter' &&
                (event.metaKey || event.ctrlKey) &&
                !composingKey(event.nativeEvent) &&
                !missing.length &&
                !readOnly
              ) {
                event.preventDefault()
                begin()
              }
            }}
          />
          {missing.length > 0 ? (
            <div className="studio-idea-foot" role="alert">
              <p>尚未配置模型平台，无法{missing.join('、')}。请在设置中填写平台密钥。</p>
              <Button type="button" variant="primary" size="lg" onClick={openProviderSettings}>
                前往设置
              </Button>
            </div>
          ) : (
            <div className="studio-idea-foot">
              <p>自动生成故事和画面，平台按用量计费。生成视频前需要确认。</p>
              <Button
                type="submit"
                variant="primary"
                size="lg"
                disabled={readOnly || !text.trim()}
                title={text.trim() ? withShortcut('开始创作', 'mod+enter') : '请先输入创意'}
              >
                <Icon name="sparkle" />
                开始创作
              </Button>
            </div>
          )}
        </div>
        <div className="studio-examples" role="group" aria-label="示例">
          <span aria-hidden="true">示例</span>
          {EXAMPLES.map((example) => (
            <button
              key={example}
              type="button"
              disabled={readOnly}
              onClick={() => setText(example)}
            >
              {example}
            </button>
          ))}
        </div>
        <div className="studio-idea-options">
          <StudioPresets
            aspect={shape}
            look={look}
            images={styleImages}
            settings={settings}
            design={defaults.creativeDefaults ?? {}}
            duration={defaults.defaultDuration}
            disabled={readOnly}
            onChange={(patch, bundle) => {
              setDefaults(patch)
              if (!bundle) return
              setSettings(withGenerationSettings(settings, bundle))
              if (bundle.aspectRatio === '16:9' || bundle.aspectRatio === '9:16')
                setShape(bundle.aspectRatio)
              const style = bundle.design.style
              if (style) setLook({ id: style.id, text: style.template, images: style.images })
            }}
          />
          <Choice<string>
            label="画风"
            wrap={allLooks}
            value={selectedLook?.id ?? 'current'}
            options={[...choices, ...customOption]}
            more={
              <div className="flex items-center gap-tight">
                <Button
                  variant="quiet"
                  aria-expanded={allLooks}
                  onClick={() => setAllLooks(!allLooks)}
                >
                  {allLooks ? '收起' : '更多画风（' + looks.length + '）'}
                  <Icon name={allLooks ? 'chevronUp' : 'chevronDown'} size={14} />
                </Button>
                {!readOnly && (
                  <Button
                    variant="quiet"
                    iconOnly
                    title="管理画风"
                    aria-label="管理画风"
                    onClick={() => managePresets('style')}
                  >
                    <Icon name="sliders" size={16} />
                  </Button>
                )}
              </div>
            }
            onChange={(id) => {
              const item = looks.find((p) => p.id === id)
              if (item) setLook({ id, text: item.value, images: item.images })
            }}
          />
          {allLooks && (
            <div className="studio-idea-inset flex flex-wrap items-center gap-related">
              <Input
                className="min-w-0 flex-1"
                aria-label="自定义画风"
                placeholder="自定义画风，例如：岭南水彩手绘，薄雾透亮"
                value={custom ? look : ''}
                readOnly={readOnly}
                onChange={(event) => setLook({ text: event.target.value })}
                onKeyDown={(event) => event.stopPropagation()}
              />
              {!readOnly && (
                <Button
                  variant="secondary"
                  onClick={() =>
                    managePresets(
                      'style',
                      custom && look.trim() ? look : '',
                      custom ? styleImages : undefined,
                    )
                  }
                >
                  <Icon name="plus" size={14} />
                  新建画风
                </Button>
              )}
            </div>
          )}
          <div className="studio-idea-inset empty:hidden">
            <LookNotice look={look} videoModel={videoModel} />
          </div>
          <Choice<Idea['aspectRatio']>
            label="画幅"
            value={shape}
            options={SHAPES}
            onChange={setShape}
          />
          <Choice<number>
            label="时长"
            value={shotCount}
            options={
              seconds
                ? LENGTHS.map((length) => ({
                    ...length,
                    hint: `约 ${length.value} 个镜头，每镜 ${seconds} 秒`,
                  }))
                : LENGTHS
            }
            onChange={setShotCount}
          />
          {(['image', 'video'] as const).map((stage) => (
            <div key={stage} className="studio-idea-model">
              <span>{stage === 'image' ? '画面生成' : '视频生成'}</span>
              <StageSettings
                stage={stage}
                value={settings[stage] ?? {}}
                ratio={shape}
                fixedRatio
                onChange={(_what, patch) =>
                  setSettings({ ...settings, [stage]: { ...settings[stage], ...patch } })
                }
              />
            </div>
          ))}
        </div>
      </form>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="quiet" disabled={readOnly} onClick={onWrite}>
          使用已有剧本
        </Button>
        <Button variant="quiet" onClick={() => switchMode('flow')}>
          在画布中创作
        </Button>
      </div>
    </div>
  )
}
