import {
  samePresetImages,
  cutTimes,
  SHOT_SIZES,
  type Shot,
  type ShotCut,
  type CreativePreset,
} from '@plein/nodes'
import { useState } from 'react'
import { usePresets } from '../presets/catalog'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Select } from '../../ui/Select'
import { MIN_CUT_SECONDS, minimumDuration, resizeCuts } from './cutDuration'
import { Field } from './Field'
import { seconds } from './model'

const MAX = 12
const AUTO = { value: '', label: '自动' }
const round = (value: number) => Math.round(value * 10) / 10

/** 一段视频内的几个分段：各有时长、景别、运镜和动作，生成时按时间写进提示词。 */
export function Cuts({
  shot,
  readOnly,
  onChange,
}: {
  shot: Shot
  readOnly: boolean
  onChange(patch: Partial<Shot>): void
}) {
  const moves = usePresets().filter((p) => p.kind === 'camera.move')
  const times = cutTimes(shot)
  // 时长改过以后按现在的秒数编辑，不用回头换算比例
  const cuts = times.map(({ cut, from, to }) => ({ ...cut, seconds: round(to - from) }))
  const rows = cuts.map((cut, i) => ({ cut, i, key: `cut-${i}` }))
  const full = cuts.length >= MAX
  const tooShort = shot.duration < (cuts.length + 1) * MIN_CUT_SECONDS
  const save = (next: ShotCut[], total = shot.duration) => {
    const duration = Math.max(minimumDuration(next), Math.min(30, total))
    onChange({ cuts: resizeCuts(next, duration), duration })
  }
  const patch = (at: number, change: Partial<ShotCut>) => {
    // 改文字、景别或运镜时不把显示用的舍入时长写回去。
    if (change.seconds === undefined) {
      onChange({ cuts: shot.cuts!.map((cut, i) => (i === at ? { ...cut, ...change } : cut)) })
      return
    }
    const others = cuts.reduce((sum, cut, i) => (i === at ? sum : sum + cut.seconds), 0)
    const value = Math.min(change.seconds, round(30 - others))
    save(
      cuts.map((cut, i) => (i === at ? { ...cut, seconds: value } : cut)),
      round(others + value),
    )
  }
  const split = () => {
    const half = shot.duration / 2
    save([
      {
        seconds: half,
        shotSize: shot.shotSize,
        cameraMotion: shot.cameraMotion,
        motionImages: shot.directionImages?.cameraMotion,
        text: '',
      },
      { seconds: half, text: '' },
    ])
  }
  // 尽量平分末段，末段不够时向前挪切点，保持镜头总时长。
  const add = () => {
    if (full || tooShort) return
    const last = cuts.at(-1)!
    const half = last.seconds / 2
    save([...cuts.slice(0, -1), { ...last, seconds: half }, { seconds: half, text: '' }])
  }
  const remove = (at: number) => {
    // 时长并入相邻的一段；只剩一段时恢复为连续镜头，写过的内容并回描述
    const next = cuts.filter((_, i) => i !== at)
    const heir = Math.max(0, at - 1)
    next[heir] = { ...next[heir]!, seconds: round(next[heir]!.seconds + cuts[at]!.seconds) }
    if (next.length > 1) return save(next)
    const [only] = next
    const base = shot.motionPrompt || shot.description
    onChange({
      cuts: [],
      ...(only!.shotSize ? { shotSize: only!.shotSize } : {}),
      cameraMotion: only!.cameraMotion,
      directionImages: { cameraMotion: only!.motionImages },
      ...(only!.text.trim()
        ? { motionPrompt: [base, only!.text.trim()].filter(Boolean).join('；') }
        : {}),
    })
  }
  if (!cuts.length && readOnly) return null
  return (
    <section aria-label="分段">
      <div className="flex items-center justify-between">
        <h3 className="studio-label">分段{cuts.length > 0 && `（${cuts.length}）`}</h3>
        {!readOnly && (
          <Button
            variant="quiet"
            size="sm"
            disabled={full || tooShort}
            title={
              full
                ? '最多可添加 12 个分段'
                : tooShort
                  ? '每段至少 0.5 秒，请先增加镜头时长'
                  : cuts.length
                    ? '在镜头末尾添加分段，总时长不变'
                    : '在一段视频内切换多个分镜，各自设置时长、景别和运镜'
            }
            onClick={cuts.length ? add : split}
          >
            <Icon name="plus" size={14} />
            {cuts.length ? '添加分段' : '拆成分段'}
          </Button>
        )}
      </div>
      {cuts.length > 0 && (
        <>
          <div className="studio-cut-bar" aria-hidden>
            {rows.map(({ cut, i, key }) => (
              <span key={key} style={{ flexGrow: cut.seconds }}>
                {i + 1}
              </span>
            ))}
          </div>
          <ol className="studio-cuts">
            {rows.map(({ cut, i, key }) => (
              <li key={key} aria-label={`分段 ${i + 1}`}>
                <div className="flex items-center gap-1">
                  <span className="min-w-0 flex-1 truncate text-xs text-ink-muted tabular-nums">
                    {i + 1} · {seconds(times[i]!.from)}–{seconds(times[i]!.to)} 秒
                  </span>
                  <SecondsInput
                    label={`分段 ${i + 1} 时长（秒）`}
                    value={cut.seconds}
                    readOnly={readOnly}
                    onCommit={(value) => patch(i, { seconds: value })}
                  />
                  {!readOnly && (
                    <Button
                      variant="quiet"
                      size="sm"
                      iconOnly
                      aria-label={`删除分段 ${i + 1}`}
                      title="删除分段，时长并入相邻分段"
                      onClick={() => remove(i)}
                    >
                      <Icon name="x" size={14} />
                    </Button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-1">
                  <Select
                    aria-label={`分段 ${i + 1} 景别`}
                    className="ui-input-xs w-full"
                    disabled={readOnly}
                    value={cut.shotSize ?? ''}
                    options={[
                      { value: '', label: '景别：自动' },
                      ...SHOT_SIZES.map((size) => ({ value: size, label: size })),
                    ]}
                    onChange={(value) =>
                      patch(i, { shotSize: (value || undefined) as ShotCut['shotSize'] })
                    }
                  />
                  <Select
                    aria-label={`分段 ${i + 1} 运镜`}
                    className="ui-input-xs w-full"
                    disabled={readOnly}
                    value={moveOf(cut, moves)?.id ?? (cut.cameraMotion ? 'current' : '')}
                    options={moveOptions(cut, moves)}
                    onChange={(id) => {
                      if (id === 'current') return
                      const move = moves.find((item) => item.id === id)
                      patch(i, { cameraMotion: move?.template, motionImages: move?.images })
                    }}
                  />
                </div>
                <Field
                  label={`分段 ${i + 1} 内容`}
                  hideLabel
                  rows={2}
                  value={cut.text}
                  readOnly={readOnly}
                  placeholder="这一段的画面与动作"
                  onCommit={(text) => patch(i, { text })}
                />
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  )
}

/** 已有的写法不在预设里时照样列出来，不丢掉 */
function moveOf(cut: ShotCut, moves: CreativePreset[]) {
  return moves.find(
    (p) => p.template === cut.cameraMotion && samePresetImages(p.images, cut.motionImages),
  )
}
function moveOptions(cut: ShotCut, moves: CreativePreset[]) {
  const list = moves.map((item) => ({
    value: item.id,
    label: item.title + (item.images?.length ? ' · ' + item.images.length + ' 图' : ''),
  }))
  const own = cut.cameraMotion && !moveOf(cut, moves)
  return [
    { ...AUTO, label: '运镜：自动' },
    ...list,
    ...(own ? [{ value: 'current', label: cut.cameraMotion! }] : []),
  ]
}

function SecondsInput({
  label,
  value,
  readOnly,
  onCommit,
}: {
  label: string
  value: number
  readOnly: boolean
  onCommit(value: number): void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      className="ui-input ui-input-xs w-12 flex-none text-center tabular-nums"
      inputMode="decimal"
      aria-label={label}
      title="时长（秒）"
      readOnly={readOnly}
      value={draft ?? seconds(value)}
      onChange={(event) => setDraft(event.target.value.replace(/[^\d.]/g, ''))}
      onBlur={() => {
        const next = Number(draft)
        if (draft !== null && next >= MIN_CUT_SECONDS && next <= 30 && next !== value)
          onCommit(round(next))
        setDraft(null)
      }}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}
