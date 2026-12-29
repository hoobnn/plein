import type { Engine } from '@plein/canvas-core'
import { type BundleKey, SCENE_KEYS } from '@plein/nodes'
import { DesignFields, PresetSelect } from '../presets/PresetSelect'
import type { StudioShot } from './model'
import { updateShots } from './shots'

const keys = [...SCENE_KEYS, 'speech'] as const

/** 多选只提交当前改动的键，不能把第一镜的其他设定覆盖到其余镜头上。 */
export function ShotDesign({ engine, shots }: { engine: Engine; shots: StudioShot[] }) {
  const design = shots[0]?.shot.creative ?? {}
  const mixed = new Set<BundleKey>(
    keys.filter((k) =>
      shots.some((s) => JSON.stringify(s.shot.creative?.[k]) !== JSON.stringify(design[k])),
    ),
  )
  const titles = keys.flatMap((k) => (!mixed.has(k) && design[k] ? [design[k]!.title] : []))
  const readOnly = engine.doc.readOnly
  return (
    <details className="studio-more">
      <summary>
        场景、人物与配音
        {titles.length || mixed.size ? ' · ' + (mixed.size ? '多个值' : titles.join('、')) : ''}
      </summary>
      <div className="mt-block grid min-w-0 grid-cols-1 gap-block">
        <DesignFields
          keys={keys}
          design={design}
          mixed={mixed}
          disabled={readOnly}
          onChange={(key, choice) => updateShots(engine, shots, { creative: { [key]: choice } })}
        />
        <div className="flex flex-col gap-tight">
          <span className="text-xs font-medium text-ink-muted">按剪辑节奏设定镜长</span>
          <PresetSelect
            kind="pacing"
            label="镜头节奏预设"
            placeholder="选择每镜时长"
            disabled={readOnly}
            onChange={(p) => {
              if (p?.pacing) updateShots(engine, shots, { duration: p.pacing.shotSeconds })
            }}
          />
          <p className="ui-help">这里只改变所选镜头的时长，倍速和对白间隔在成片中设置。</p>
        </div>
      </div>
    </details>
  )
}
