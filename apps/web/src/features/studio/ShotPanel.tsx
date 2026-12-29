import type { Engine } from '@plein/canvas-core'
import {
  designOf,
  negativeField,
  normalizeDialogue,
  reconcileDialogue,
  visualText,
} from '@plein/nodes'
import { selectedModel } from '../../canvas/modelParams'
import { findNode } from '../../canvas/nodes'
import { useCatalog } from '../../stores/catalog'
import { ShotDesign } from './ShotDesign'
import { useId, useState } from 'react'
import { assetUrls } from '../../api/client'
import { switchMode, useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { Select } from '../../ui/Select'
import { acceptShots } from './decide'
import { ClipInputs } from './ClipInputs'
import { chainShots, clipLimits, clipMode, setClipMode } from './clip'
import { Cuts } from './Cuts'
import { minimumDuration } from './cutDuration'
import { Directing } from './Directing'
import { Field } from './Field'
import { byBoard } from './film'
import { GenerateSettings } from './GenerateSettings'
import { addSavedSubject, durationRange, generateShots } from './actions'
import {
  addShotSubject,
  removeShotSubject,
  seconds,
  shotSubjects,
  type StudioShot,
  type StudioSubject,
  takesOf,
  updateShot,
} from './model'
import { markSeen, pendingStage, useReview } from './review'
import { SavedSubjects } from './SavedSubjects'
import { removeShots, updateShots } from './shots'
import { type Stage, useStudio } from './store'
import { VoiceLines } from './VoiceLines'

/** 右侧（多选时）：几镜一起生成、一起改。 */
export function BatchPanel({
  engine,
  shots,
  total,
  stage,
  onClose,
}: {
  engine: Engine
  stage: Stage
  shots: StudioShot[]
  total: number
  onClose(): void
}) {
  const [starting, setStarting] = useState(false)
  const readOnly = engine.doc.readOnly
  const idle = shots.filter((shot) => shot.state !== 'running')
  const run = async (list: StudioShot[]) => {
    setStarting(true)
    if (await generateShots(engine, stage, byBoard(list))) markSeen(list, stage)
    setStarting(false)
  }
  /** 几镜都一样时才显示值 */
  const same = <T,>(read: (shot: StudioShot) => T): T | undefined => {
    const values = new Set(shots.map(read))
    return values.size === 1 ? [...values][0] : undefined
  }
  // index 已按全片顺序从 1 编号，跨表时也只有最后一镜没有下一镜。
  const linkable = stage === 'video' ? shots.filter((shot) => shot.index < total) : []
  const modes = new Set((stage === 'video' && !linkable.length ? shots : linkable).map(clipMode))
  const clip = modes.size === 1 ? [...modes][0]! : ''
  const lack = idle.filter((shot) => !takesOf(shot[stage], stage).length)
  const seen = useReview((s) => s.seen)
  const undecided = shots.filter((shot) => pendingStage(shot, seen) === stage)
  const what = stage === 'image' ? '画面' : '视频'
  return (
    <aside className="studio-panel studio-shot-panel" aria-label="批量编辑">
      <header className="studio-panel-head">
        <h2 className="text-base font-medium">已选 {shots.length} 个镜头</h2>
        <Button variant="quiet" size="sm" title="取消多选（Esc）" onClick={onClose}>
          取消
        </Button>
      </header>
      <div className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
        {!readOnly && (
          <div className="flex flex-col gap-2">
            {undecided.length > 0 && (
              <Button variant="secondary" onClick={() => acceptShots(engine, undecided, stage)}>
                <Icon name="check" size={16} />
                采用所选{what}
              </Button>
            )}
            {lack.length > 0 && (
              <Button variant="secondary" disabled={starting} onClick={() => void run(lack)}>
                <Icon name="sparkle" size={16} />
                生成缺少的 {lack.length} 个{what}
              </Button>
            )}
            {idle.length > lack.length && (
              <Button variant="secondary" disabled={starting} onClick={() => void run(idle)}>
                <Icon name="retry" size={16} />
                全部重新生成
              </Button>
            )}
          </div>
        )}
        <GenerateSettings engine={engine} shots={shots} all={shots} stage={stage} />
        {stage === 'video' && (
          <div>
            <span className="studio-label">生成方式</span>
            <Select
              aria-label="生成方式"
              className="w-full"
              value={clip}
              disabled={readOnly}
              options={[
                ...(clip === 'image' || clip === 'frames'
                  ? []
                  : [{ value: clip, label: clip ? '全能参考' : '多个值', disabled: true }]),
                { value: 'image', label: '首帧' },
                {
                  value: 'frames',
                  label: '首尾帧，衔接下一镜画面',
                  disabled: shots.some(
                    (shot) => clipLimits(shot)?.videoModes?.includes('frames') === false,
                  ),
                },
              ]}
              onChange={(value) => {
                if (value === 'frames') void chainShots(engine, linkable)
                else for (const shot of shots) setClipMode(engine, shot, 'image')
              }}
            />
          </div>
        )}
        <Directing
          stage={stage}
          readOnly={readOnly}
          value={shots.map((item) => item.shot)}
          onChange={(patch) => updateShots(engine, shots, patch)}
        />
        <ShotDesign engine={engine} shots={shots} />
        <DurationField
          value={same((shot) => shot.shot.duration)}
          minimum={shots.reduce((min, shot) => Math.max(min, minimumDuration(shot.shot.cuts)), 1)}
          readOnly={readOnly}
          onCommit={(duration) => updateShots(engine, shots, { duration })}
        />
        {!readOnly && (
          <Button variant="quiet" className="self-start" onClick={() => removeShots(engine, shots)}>
            <Icon name="trash" size={16} />
            删除 {shots.length} 个镜头
          </Button>
        )}
      </div>
    </aside>
  )
}

/** 右侧：画面怎么写、怎么拍、用哪些参考；模型和参数固定在底部。 */
export function ShotPanel({
  engine,
  shot,
  all,
  stage,
  subjects,
}: {
  engine: Engine
  shot: StudioShot
  all: StudioShot[]
  stage: Stage
  subjects: StudioSubject[]
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [browsing, setBrowsing] = useState(false)
  const closeAdd = () => {
    setAnchor(null)
    setBrowsing(false)
  }
  const readOnly = engine.doc.readOnly
  const data = shot.shot
  const promptKey = stage === 'image' ? 'imagePrompt' : 'motionPrompt'
  const cast = shotSubjects(engine, data)
  const save = (patch: Parameters<typeof updateShot>[3]) =>
    updateShot(engine, shot.boardId, data.id, patch)
  const available = subjects.filter(
    (subject) => subject.id && !cast.some((item) => item.id === subject.id),
  )
  const openSubject = (id: string | undefined, name: string) => {
    useStudio.getState().selectSubject(id ?? `name:${name}`)
    switchMode('subjects')
  }
  return (
    <aside className="studio-panel studio-shot-panel" aria-label="镜头详情">
      <div className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
        <Field
          label={
            stage === 'image' ? '画面描述' : (data.cuts?.length ?? 0) > 1 ? '整体描述' : '动态描述'
          }
          value={data[promptKey] || data.description}
          rows={5}
          readOnly={readOnly}
          placeholder={stage === 'image' ? '角色、动作、地点、构图' : '角色动作的先后顺序与表演'}
          onCommit={(text) =>
            // 空白的一镜先写描述，画面和视频共用；之后各写各的
            save(data.description.trim() ? { [promptKey]: text } : { description: text })
          }
        />
        {stage === 'video' && <Cuts shot={data} readOnly={readOnly} onChange={save} />}
        <Directing
          stage={stage}
          value={data}
          segmented={stage === 'video' && (data.cuts?.length ?? 0) > 1}
          readOnly={readOnly}
          total={all.length}
          onChange={(patch) => save(typeof patch === 'function' ? patch(data) : patch)}
          onApplyAll={(patch) => updateShots(engine, all, patch)}
        />
        <ShotDesign engine={engine} shots={[shot]} />
        {stage === 'video' && <ClipInputs engine={engine} shot={shot} />}
        <section>
          <h3 className="studio-label">出场主体</h3>
          <div className="flex flex-wrap gap-2">
            {cast.map((item) => (
              <span key={item.name} className="studio-cast" data-missing={!item.image || undefined}>
                <button
                  type="button"
                  className="flex min-w-0 items-center gap-2"
                  title={item.image ? `查看${item.label}` : `${item.label}缺少参考图`}
                  onClick={() => openSubject(item.id, item.name)}
                >
                  {item.image ? (
                    <img alt="" src={assetUrls.variant(item.image, 'thumb-256')} />
                  ) : (
                    <span className="studio-cast-empty">
                      <Icon name="plus" size={12} />
                    </span>
                  )}
                  <span className="truncate">{item.label}</span>
                </button>
                {!readOnly && (
                  <button
                    type="button"
                    className="studio-cast-remove"
                    aria-label={`从镜头中移除${item.label}`}
                    onClick={() => removeShotSubject(engine, shot, item.name)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </span>
            ))}
            {!readOnly && (
              <Button
                variant="quiet"
                size="sm"
                aria-expanded={!!anchor}
                onClick={(event) => (anchor ? closeAdd() : setAnchor(event.currentTarget))}
              >
                <Icon name="plus" size={14} />
                添加
              </Button>
            )}
          </div>
          <AnimatePresence>
            {anchor && (
              <Popover
                anchor={anchor}
                onClose={closeAdd}
                label="添加出场主体"
                placement="below"
                width={browsing ? 380 : 260}
                scrollKey={browsing ? 'library' : 'menu'}
              >
                {browsing ? (
                  <SavedSubjects
                    engine={engine}
                    onPick={async (item) => {
                      const id = await addSavedSubject(engine, item)
                      if (id) addShotSubject(engine, shot, id)
                      closeAdd()
                    }}
                  />
                ) : (
                  <>
                    <div className="ui-scrollbar max-h-72 overflow-y-auto">
                      {available.map((subject) => (
                        <Button
                          key={subject.key}
                          variant="menu"
                          onClick={() => {
                            addShotSubject(engine, shot, subject.id!)
                            closeAdd()
                          }}
                        >
                          {subject.images[0] ? (
                            <img
                              alt=""
                              className="size-6 rounded-sm object-cover"
                              src={assetUrls.variant(subject.images[0], 'thumb-256')}
                            />
                          ) : (
                            <Icon name="character" />
                          )}
                          <span className="truncate">{subject.name}</span>
                        </Button>
                      ))}
                      {!available.length && (
                        <p className="p-3 text-xs text-ink-subtle">没有可添加的主体</p>
                      )}
                    </div>
                    <div className="ui-sep" />
                    <Button variant="menu" onClick={() => setBrowsing(true)}>
                      <Icon name="library" />
                      从资产库添加
                    </Button>
                    <Button variant="menu" onClick={() => switchMode('subjects')}>
                      <Icon name="plus" />
                      新建主体
                    </Button>
                  </>
                )}
              </Popover>
            )}
          </AnimatePresence>
        </section>
        <Field
          label="台词"
          value={data.dialogue
            .map((line) => (line.character ? `${line.character}：${line.line}` : line.line))
            .join('\n')}
          rows={Math.max(1, Math.min(4, data.dialogue.length))}
          readOnly={readOnly}
          placeholder="角色：台词，每行一句"
          onCommit={(text) =>
            save({
              // 整段编辑没有逐行身份，按说话人和原文找回未改的台词及其配音。
              dialogue: reconcileDialogue(
                normalizeDialogue(data.id, data.dialogue),
                text
                  .split('\n')
                  .map((line) => line.trim())
                  .filter(Boolean)
                  .map((line) => {
                    const match = /^([^：:]{1,40})[：:](.*)$/.exec(line)
                    const character = match?.[1]?.trim() ?? ''
                    return {
                      character,
                      line: match ? match[2]!.trim() : line,
                    }
                  }),
              ),
            })
          }
        />
        <DurationField
          value={data.duration}
          minimum={minimumDuration(data.cuts)}
          range={stage === 'video' ? durationRange(shot) : undefined}
          readOnly={readOnly}
          onCommit={(duration) => save({ duration })}
        />
        {stage === 'video' && <VoiceLines engine={engine} shot={shot} />}
        {!!data.description.trim() && !!data[promptKey].trim() && (
          <Field
            label="镜头概述（用于列表，不参与生成）"
            value={data.description}
            rows={2}
            readOnly={readOnly}
            onCommit={(description) => save({ description })}
          />
        )}
        <FullPrompt shot={shot} stage={stage} />
      </div>
      <footer className="studio-panel-foot">
        <GenerateSettings engine={engine} shots={[shot]} all={all} stage={stage} />
      </footer>
    </aside>
  )
}

/** 实际提交给模型的完整提示词，供核对 */
function FullPrompt({ shot, stage }: { shot: StudioShot; stage: Stage }) {
  const catalog = useCatalog((s) => s.catalog)
  const node = shot[stage]
  const info = findNode(catalog, node?.nodeType)
  const model = info && selectedModel(catalog, info, node?.params)
  const design = designOf(node?.params?.creative)
  const native = negativeField(model?.info)
  const text = [node?.params?.prompt, visualText(design, stage === 'video', !!native)]
    .filter(Boolean)
    .join('\n')
  if (!text.trim()) return null
  return (
    <details className="studio-more">
      <summary>完整提示词</summary>
      <p className="pt-2 text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-muted select-text">
        {text}
      </p>
      {native && design.negative && (
        <p className="ui-help">负面提示词 · {design.negative.template}</p>
      )}
      <Button
        variant="quiet"
        size="sm"
        className="mt-1"
        onClick={() =>
          void navigator.clipboard
            .writeText(text)
            .then(() => useCanvas.getState().notify('已复制提示词'))
        }
      >
        复制
      </Button>
    </details>
  )
}

function DurationField({
  value,
  minimum,
  range,
  readOnly,
  onCommit,
}: {
  value?: number
  minimum: number
  /** 所选视频模型支持的时长 */
  range?: { min?: number; max?: number }
  readOnly: boolean
  onCommit(value: number): void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = value === undefined ? '' : seconds(value)
  const id = useId()
  return (
    <div>
      <label htmlFor={id} className="studio-label">
        时长（{range?.min && range.max ? `${range.min}–${range.max} ` : ''}秒）
      </label>
      <input
        id={id}
        aria-describedby={minimum > 1 ? id + '-help' : undefined}
        className="ui-input w-full tabular-nums"
        inputMode="decimal"
        readOnly={readOnly}
        placeholder={value === undefined ? '多个值' : undefined}
        value={draft ?? shown}
        onChange={(event) => setDraft(event.target.value.replace(/[^\d.]/g, ''))}
        onBlur={() => {
          const next = Number(draft)
          // 没真正改动时保留原来按帧算出的精确值
          if (draft !== null && draft !== shown && next >= 1 && next <= 30)
            onCommit(Math.max(minimum, next))
          setDraft(null)
        }}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
      />
      {minimum > 1 && (
        <p id={id + '-help'} className="ui-help">
          每段至少 0.5 秒，镜头时长最少 {minimum} 秒
        </p>
      )}
    </div>
  )
}
