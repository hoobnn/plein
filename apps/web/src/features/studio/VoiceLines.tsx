import type { Engine } from '@plein/canvas-core'
import { setParams } from '@plein/doc'
import { useRef, useState } from 'react'
import { assetUrls } from '../../api/client'
import { constrainFields, selectedModel } from '../../canvas/modelParams'
import { fieldsOf, findNode } from '../../canvas/nodes'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Select } from '../../ui/Select'
import { isBusy, type StudioShot } from './model'
import { redoVoice } from './shots'

const SPEEDS = ['0.8', '0.9', '1', '1.1', '1.2', '1.4']

/** 已经配好的台词：逐句听，不满意就单独重配，不动别的句子。 */
export function VoiceLines({ engine, shot }: { engine: Engine; shot: StudioShot }) {
  const catalog = useCatalog((s) => s.catalog)
  const audio = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const voices = shot.voices.filter((voice) => voice.needed && voice.node && voice.assetId)
  if (!voices.length) return null
  const play = (id: string) => {
    const el = audio.current
    if (!el) return
    if (playing === id) return el.pause()
    el.src = assetUrls.original(id)
    setPlaying(id)
    void el.play().catch(() => setPlaying(null))
  }
  const info = findNode(catalog, 'plein/speech')
  return (
    <section aria-label="配音">
      <h3 className="studio-label">配音</h3>
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- 台词就写在旁边 */}
      <audio ref={audio} onPause={() => setPlaying(null)} onEnded={() => setPlaying(null)} />
      {voices.map((voice) => {
        const node = voice.node!
        const params = { ...info?.defaults, ...node.params }
        const model = info && selectedModel(catalog, info, params)?.info
        const speedable =
          !!info &&
          constrainFields(info, fieldsOf(info), model?.limits, params, 0, model).some(
            ([key]) => key === 'speed',
          )
        const speed = String(node.params?.speed ?? 1)
        const busy = isBusy(node)
        return (
          <div key={voice.line} className="flex items-center gap-1 py-1">
            <Button
              variant="quiet"
              size="sm"
              iconOnly
              aria-label={`${playing === voice.assetId ? '停止' : '试听'}：${voice.text}`}
              onClick={() => play(voice.assetId!)}
            >
              <Icon name={playing === voice.assetId ? 'pause' : 'play'} size={14} />
            </Button>
            <span className="min-w-0 flex-1 truncate text-xs" title={voice.text}>
              {voice.text}
            </span>
            {speedable && !engine.doc.readOnly && (
              <Select
                aria-label={`语速：${voice.text}`}
                className="ui-input-xs w-20 flex-none"
                value={speed}
                options={[...new Set([...SPEEDS, speed])]
                  .sort((a, b) => Number(a) - Number(b))
                  .map((value) => ({ value, label: `${value} 倍` }))}
                onChange={(value) => {
                  engine.doc.undo.stopCapturing()
                  setParams(engine.doc, node.id, { speed: Number(value) })
                  engine.doc.flush()
                }}
              />
            )}
            {!engine.doc.readOnly && (
              <Button
                variant="quiet"
                size="sm"
                iconOnly
                busy={busy}
                aria-label={`重新生成配音：${voice.text}`}
                title="重新生成配音"
                onClick={() => void redoVoice(engine, node.id)}
              >
                <Icon name="retry" size={14} />
              </Button>
            )}
          </div>
        )
      })}
    </section>
  )
}
