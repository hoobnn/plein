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
import { LOOKS } from './looks'
import { LookSwatch } from './LookSwatch'
import { useSavedItems } from './SavedSubjects'
import type { FilmSettings } from './settings'

const EXAMPLES = [
  '小猫第一次坐地铁，结果坐过了站',
  '外卖员在雨夜捡到一只会说话的狗',
  '奶奶的旧手机，突然收到三十年前的短信',
]

/** 先列最常用的几种，其余展开后选 */
const COMMON = ['真人实拍', '3D 动画', '手绘绘本', '日式动画']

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
  options: ReadonlyArray<{ label: string; hint?: string; value: NoInfer<T> }>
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
    <div className="studio-choice" data-wrap={wrap || undefined}>
      <span aria-hidden="true">{label}</span>
      <div role="radiogroup" aria-label={label}>
        {options.map((option, i) => (
          <button
            key={option.label}
            type="button"
            role="radio"
            aria-checked={i === picked}
            tabIndex={i === Math.max(0, picked) ? 0 : -1}
            title={label === '画风' ? String(option.value) : undefined}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => move(event, i)}
          >
            <LookSwatch look={String(option.value)} />
            {option.label}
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
  const [chosenLook, setLook] = useState<string | null>(null)
  // 没选过画风时，避开当前视频模型会拒绝的写实人物
  const look =
    chosenLook ??
    last.look ??
    LOOKS.find((item) => item.label === (rejectsRealPeople(videoModel) ? '3D 动画' : '真人实拍'))!
      .value
  const [allLooks, setAllLooks] = useState(false)
  const custom = !LOOKS.some((item) => item.value === look)
  const mine = useSavedItems()
    .items.filter((item) => item.kind === 'style' && item.description.trim())
    .map((item) => ({ label: item.name, value: item.description }))
  const [chosenShape, setShape] = useState<Idea['aspectRatio'] | null>(null)
  const shape = chosenShape ?? last.aspectRatio ?? aspect
  const [shotCount, setShotCount] = useState<number>(4)
  const missing = missingAbilities(catalog)
  const readOnly = engine.doc.readOnly
  const begin = () => {
    if (!text.trim()) return
    onAspect(shape)
    plantIdea(
      engine,
      { text: text.trim(), look: look.trim(), aspectRatio: shape, shotCount },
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
          <Choice<string>
            label="画风"
            wrap={allLooks}
            value={look}
            options={
              allLooks
                ? [...LOOKS, ...mine]
                : [
                    ...LOOKS.filter((item) => COMMON.includes(item.label) || item.value === look),
                    // 沿用上一集或自己写的画风时，收起后也看得到选中的是哪个
                    ...(custom && look.trim()
                      ? [
                          mine.find((item) => item.value === look) ?? {
                            label: '自定义',
                            value: look,
                          },
                        ]
                      : []),
                  ]
            }
            more={
              <Button
                type="button"
                variant="quiet"
                aria-expanded={allLooks}
                onClick={() => setAllLooks(!allLooks)}
              >
                {allLooks ? '收起' : `更多画风（${LOOKS.length}）`}
                <Icon name={allLooks ? 'chevronUp' : 'chevronDown'} size={14} />
              </Button>
            }
            onChange={setLook}
          />
          {allLooks && (
            <Input
              className="studio-idea-inset"
              aria-label="自定义画风"
              placeholder="自定义画风，例如：岭南水彩手绘，薄雾透亮"
              value={custom ? look : ''}
              readOnly={readOnly}
              onChange={(event) => setLook(event.target.value)}
              onKeyDown={(event) => event.stopPropagation()}
            />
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
            options={LENGTHS}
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
