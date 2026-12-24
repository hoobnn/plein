import type { Engine } from '@plein/canvas-core'
import { type CanvasElement, createElement, setParams } from '@plein/doc'
import {
  findMentions,
  NO_SPEED,
  pickShotPresets,
  SHOT_PRESETS_KEY,
  type ShotSpeed,
  shotConflicts,
  shotLinesIntact,
  shotStateOf,
  slotsFor,
} from '@plein/nodes'
import type { ShotSlot } from '@plein/plugin-sdk'
import type { Catalog } from '@plein/protocol'
import { useState } from 'react'
import { findNode, mentionTargets, type NodeInfo, nodeElement } from '../../canvas/nodes'
import { freeSpotRight } from '../../canvas/presets'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Popover } from '../../ui/Popover'
import { AnimatePresence } from '../../ui/motion'
import { Segmented } from '../../ui/Segmented'
import { PresetPreview, SizePreview } from '../studio/Previews'

const LABELS: Record<ShotSlot, string> = {
  'camera.move': '运镜',
  'camera.shot': '景别',
  'camera.angle': '角度',
  'camera.light': '光影',
  style: '风格',
}

/** 景别示意图：大远景和大特写在相邻一档上再拉开一点 */
const SHOT_VIEWS: Record<string, Parameters<typeof SizePreview>[0]['size']> = {
  'plein/shot-extreme-long': '远景',
  'plein/shot-long': '远景',
  'plein/shot-full': '全景',
  'plein/shot-medium': '中景',
  'plein/shot-close': '近景',
  'plein/shot-closeup': '特写',
  'plein/shot-detail': '特写',
}

/** 预设的示意图；风格预设和插件预设没有示意图 */
function previewOf(slot: ShotSlot, id: string) {
  if (slot === 'camera.shot') return SHOT_VIEWS[id] ? <SizePreview size={SHOT_VIEWS[id]} /> : null
  return slot !== 'style' && id.startsWith('plein/') ? <PresetPreview id={id} /> : null
}

const SPEED_OPTIONS = [
  { value: 'slow', label: '缓慢' },
  { value: 'normal', label: '匀速' },
  { value: 'fast', label: '快速' },
] as const

const HONEST = '选中的内容会写进提示词末尾，可以直接改；效果因模型而异。'

/**
 * 镜头与风格条：运镜、景别、角度、光影、风格各一栏单选，直接列在底栏上，没选的写「自动」。
 * 选中的拼成提示词末尾的「镜头：…」「风格：…」，
 * 文字可见可改；手改过那一行后芯片显示「已改动」，再选会把新行接到末尾。
 */
export function ShotPresets({
  engine,
  el,
  node,
  catalog,
  promptKey: pk,
}: {
  engine: Engine
  el: CanvasElement
  node: NodeInfo
  catalog: Catalog | null
  promptKey: string
}) {
  const [open, setOpen] = useState<{ slot: ShotSlot; anchor: HTMLElement } | null>(null)
  const capability = node.capability
  const slots = slotsFor(capability)
  if (!slots.length) return null
  const presets = (catalog?.prompts ?? []).filter(
    (p) =>
      p.slot &&
      slots.includes(p.slot) &&
      (!p.appliesTo?.length || (!!capability && p.appliesTo.includes(capability))),
  )
  const prompt = String(el.params?.[pk] ?? '')
  const state = shotStateOf(el.params?.[SHOT_PRESETS_KEY])
  const intact = shotLinesIntact(prompt, state.lines)
  const styleCard = findMentions(prompt, mentionTargets(engine)).some(
    (m) => m.id && engine.doc.get(m.id)?.nodeType === 'plein/style',
  )
  const conflicts = shotConflicts({ prompt, state, capability, styleCard })

  const change = (c: Parameters<typeof pickShotPresets>[0]['change']) => {
    const next = pickShotPresets({ prompt, state, change: c, presets, capability })
    engine.doc.undo.stopCapturing()
    setParams(engine.doc, el.id, { [pk]: next.prompt, [SHOT_PRESETS_KEY]: next.state })
    engine.doc.undo.stopCapturing()
  }
  const saveStyleCard = (title: string, text: string) => {
    const info = findNode(catalog, 'plein/style')
    if (!info) return useCanvas.getState().notify('没有风格卡节点')
    const base = nodeElement(info)
    engine.doc.undo.stopCapturing()
    const spot = freeSpotRight(engine, el.id, base.w, base.h)
    const id = createElement(engine.doc, {
      ...base,
      name: title,
      params: { ...base.params, description: text },
      x: Math.round(spot.x),
      y: Math.round(spot.y),
    })
    engine.doc.undo.stopCapturing()
    setOpen(null)
    useCanvas
      .getState()
      .notify(`存成了风格卡「${title}」：连入参考图后，在提示词里 @${title} 会真正带上参考图`)
    engine.selection.set([id])
  }

  const current = open && presets.filter((p) => p.slot === open.slot)
  const picked = open && state.picks[open.slot]
  const move = state.picks['camera.move']

  return (
    <div className="plein-shot-presets" data-testid="shot-presets">
      <div role="group" aria-label="镜头与风格" className="flex flex-wrap items-center gap-tight">
        {slots.map((slot) => {
          const id = state.picks[slot]
          const p = id ? presets.find((x) => x.id === id) : undefined
          const edited = !!p && !intact[slot === 'style' ? 'style' : 'camera']
          const speed =
            slot === 'camera.move' &&
            p &&
            !NO_SPEED.has(p.id) &&
            state.speed &&
            state.speed !== 'normal'
              ? SPEED_OPTIONS.find((o) => o.value === state.speed)?.label
              : ''
          const art = p && previewOf(slot, p.id)
          return (
            <button
              key={slot}
              type="button"
              className="plein-shot-chip"
              data-set={!!p || undefined}
              aria-expanded={open?.slot === slot}
              data-edited={edited || undefined}
              title={
                edited
                  ? '这一行在提示词里改过了，再选会在末尾另起一行'
                  : p
                    ? p.template
                    : `${LABELS[slot]}未指定，由模型决定`
              }
              onClick={(e) =>
                setOpen(open?.slot === slot ? null : { slot, anchor: e.currentTarget })
              }
            >
              {art && (
                <span className="studio-direction-art" data-preset={p.id}>
                  {art}
                </span>
              )}
              <span className="flex-none text-ink-subtle">{LABELS[slot]}</span>
              <span className="truncate">{p ? `${speed}${p.title}` : '自动'}</span>
              {edited && <span className="flex-none text-ink-subtle">· 已改动</span>}
              <Icon name="chevronDown" size={12} />
            </button>
          )
        })}
      </div>
      {conflicts.map((c) => (
        <p key={c} className="flex items-start gap-1 text-xs text-warning">
          <span className="mt-tight shrink-0">
            <Icon name="warning" size={12} />
          </span>
          {c}
        </p>
      ))}
      <AnimatePresence>
        {open && current && (
          <Popover
            anchor={open.anchor}
            onClose={() => setOpen(null)}
            label={LABELS[open.slot]}
            width={380}
            placement="above"
            initialFocus={false}
          >
            {open.slot === 'camera.move' && (
              <div className="flex items-center gap-related">
                <Segmented
                  label="速度"
                  options={SPEED_OPTIONS}
                  value={state.speed ?? 'normal'}
                  onChange={(v: ShotSpeed) => change({ speed: v })}
                />
                {move && NO_SPEED.has(move) && <p className="ui-help">当前运镜不分速度</p>}
              </div>
            )}
            <div className="studio-options" data-plain={open.slot === 'style' || undefined}>
              {current.map((p) => {
                const art = previewOf(open.slot, p.id)
                return (
                  <button
                    key={p.id}
                    type="button"
                    className="studio-option"
                    aria-pressed={picked === p.id}
                    title={p.description ?? p.template}
                    onClick={() => {
                      change({ picks: { [open.slot]: picked === p.id ? null : p.id } })
                      setOpen(null)
                    }}
                  >
                    {art && (
                      <span className="studio-option-art" data-preset={p.id}>
                        {art}
                      </span>
                    )}
                    <span className="truncate">{p.title}</span>
                  </button>
                )
              })}
            </div>
            <p className="ui-help">{HONEST}</p>
            <footer className="studio-options-foot">
              <Button
                variant="quiet"
                size="sm"
                disabled={!picked}
                onClick={() => {
                  change({ picks: { [open.slot]: null } })
                  setOpen(null)
                }}
              >
                恢复自动
              </Button>
              <span className="flex-1" />
              {open.slot === 'style' && picked && (
                <Button
                  variant="quiet"
                  size="sm"
                  title="存成风格卡后可以连入参考图，在提示词里用 @ 引用"
                  onClick={() => {
                    const p = presets.find((x) => x.id === picked)
                    if (p) saveStyleCard(p.title, p.template)
                  }}
                >
                  存为风格卡
                </Button>
              )}
            </footer>
          </Popover>
        )}
      </AnimatePresence>
    </div>
  )
}
