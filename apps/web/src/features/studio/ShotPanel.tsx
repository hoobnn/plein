import type { Engine } from '@plein/canvas-core'
import { SHOT_SIZES } from '@plein/nodes'
import { useState } from 'react'
import { assetUrls } from '../../api/client'
import { switchMode, useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { Select } from '../../ui/Select'
import { acceptShots } from './decide'
import { ClipInputs } from './ClipInputs'
import { chainShots, clipLimits, clipMode, neighbor, setClipMode } from './clip'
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
  stage,
  onClose,
}: {
  engine: Engine
  stage: Stage
  shots: StudioShot[]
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
  const size = same((shot) => shot.shot.shotSize) ?? ''
  // 全片最后一镜没有下一镜可衔接，不影响这里显示的方式
  const linkable = shots.filter((shot) => neighbor(engine, shot, 1))
  const modes = new Set((linkable.length ? linkable : shots).map(clipMode))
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
                if (value === 'frames') void chainShots(engine, shots)
                else for (const shot of shots) setClipMode(engine, shot, 'image')
              }}
            />
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <span className="studio-label">景别</span>
            <Select
              aria-label="景别"
              className="w-full"
              value={size}
              disabled={readOnly}
              options={[
                ...(size ? [] : [{ value: '', label: '多个值', disabled: true }]),
                ...SHOT_SIZES.map((value) => ({ value, label: value })),
              ]}
              onChange={(value) =>
                updateShots(engine, shots, { shotSize: value as (typeof SHOT_SIZES)[number] })
              }
            />
          </div>
          <DurationField
            value={same((shot) => shot.shot.duration)}
            readOnly={readOnly}
            onCommit={(duration) => updateShots(engine, shots, { duration })}
          />
        </div>
        <Directing
          stage={stage}
          mixed
          readOnly={readOnly}
          value={{
            cameraMotion: same((shot) => shot.shot.cameraMotion ?? ''),
            cameraAngle: same((shot) => shot.shot.cameraAngle ?? ''),
            lighting: same((shot) => shot.shot.lighting),
            emotion: same((shot) => shot.shot.emotion),
          }}
          onChange={(patch) => updateShots(engine, shots, patch)}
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

/** 右侧：这一镜讲什么、谁出场、画面怎么写。 */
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
          label={stage === 'image' ? '画面描述' : '动态描述'}
          value={data[promptKey] || data.description}
          rows={5}
          readOnly={readOnly}
          placeholder={stage === 'image' ? '角色、动作、地点、构图' : '角色动作的先后顺序与表演'}
          onCommit={(text) =>
            // 空白的一镜先写描述，画面和视频共用；之后各写各的
            save(data.description.trim() ? { [promptKey]: text } : { description: text })
          }
        />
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
              dialogue: text
                .split('\n')
                .map((line) => line.trim())
                .filter(Boolean)
                .map((line, i) => {
                  const match = /^([^：:]{1,40})[：:](.*)$/.exec(line)
                  const character = match?.[1]?.trim() ?? ''
                  const previous = data.dialogue[i]
                  return {
                    ...(previous?.character === character ? previous : {}),
                    character,
                    line: match ? match[2]!.trim() : line,
                  }
                }),
            })
          }
        />
        <div className="grid grid-cols-2 gap-3">
          <div>
            <span className="studio-label">景别</span>
            <Select
              aria-label="景别"
              className="w-full"
              value={data.shotSize}
              disabled={readOnly}
              options={SHOT_SIZES.map((value) => ({ value, label: value }))}
              onChange={(value) => save({ shotSize: value as (typeof SHOT_SIZES)[number] })}
            />
          </div>
          <DurationField
            value={data.duration}
            range={stage === 'video' ? durationRange(shot) : undefined}
            readOnly={readOnly}
            onCommit={(duration) => save({ duration })}
          />
        </div>
        <Directing stage={stage} value={data} readOnly={readOnly} onChange={save} />
        {stage === 'video' && <VoiceLines engine={engine} shot={shot} />}
        <GenerateSettings engine={engine} shots={[shot]} all={all} stage={stage} />
        {!!data.description.trim() && !!data[promptKey].trim() && (
          <Field
            label="镜头概述（用于列表，不参与生成）"
            value={data.description}
            rows={2}
            readOnly={readOnly}
            onCommit={(description) => save({ description })}
          />
        )}
        <FullPrompt text={String(shot[stage]?.params?.prompt ?? '')} />
      </div>
    </aside>
  )
}

/** 实际提交给模型的完整提示词，供核对 */
function FullPrompt({ text }: { text: string }) {
  if (!text.trim()) return null
  return (
    <details className="studio-more">
      <summary>完整提示词</summary>
      <p className="pt-2 text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-muted select-text">
        {text}
      </p>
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
  range,
  readOnly,
  onCommit,
}: {
  value?: number
  /** 所选视频模型支持的时长 */
  range?: { min?: number; max?: number }
  readOnly: boolean
  onCommit(value: number): void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = value === undefined ? '' : seconds(value)
  return (
    <label className="block">
      <span className="studio-label">
        时长（{range?.min && range.max ? `${range.min}–${range.max} ` : ''}秒）
      </span>
      <input
        className="ui-input w-full tabular-nums"
        inputMode="decimal"
        readOnly={readOnly}
        placeholder={value === undefined ? '多个值' : undefined}
        value={draft ?? shown}
        onChange={(event) => setDraft(event.target.value.replace(/[^\d.]/g, ''))}
        onBlur={() => {
          const next = Number(draft)
          // 没真正改动时保留原来按帧算出的精确值
          if (draft !== null && draft !== shown && next >= 1 && next <= 30) onCommit(next)
          setDraft(null)
        }}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
      />
    </label>
  )
}
