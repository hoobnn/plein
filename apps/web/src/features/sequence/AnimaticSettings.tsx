import type { AnimaticShot } from '@plein/nodes'
import { ClipHead } from './ClipHead'
import { RequiredSecondsField } from './fields/RequiredSecondsField'

export function AnimaticSettings({
  shot,
  name,
  index,
  count,
  onMove,
  onChange,
}: {
  shot: AnimaticShot
  name: string
  index: number
  count: number
  onMove(to: number): void
  onChange(patch: Partial<AnimaticShot>): void
}) {
  return (
    <>
      <ClipHead
        index={index}
        count={count}
        name={name}
        info={`${shot.imageAssetId ? '' : '缺少分镜图 · '}${shot.dialogue.length ? `${shot.dialogue.length} 句配音` : '没有配音'}`}
        onMove={onMove}
      />
      {(
        [
          ['duration', '样片镜头时长（秒）', 0.2, 300],
          ['lineDelay', '对白起始延迟（秒）', 0, 30],
          ['lineGap', '对白句间停顿（秒）', 0, 10],
        ] as const
      ).map(([key, label, min, max]) => (
        <RequiredSecondsField
          key={key}
          label={label}
          value={shot[key]}
          min={min}
          max={max}
          onChange={(value) => onChange({ [key]: value })}
        />
      ))}
      <p className="ui-help">对白超出镜头时长的部分会被裁切。</p>
    </>
  )
}
