import type { Engine } from '@plein/canvas-core'
import { type CanvasElement, createElement, connect, findFreeSpot, setParams } from '@plein/doc'
import {
  builtinPreset,
  findMentions,
  moveTakesSpeed,
  pickShotPresets,
  SHOT_PRESETS_KEY,
  type ShotSpeed,
  shotConflicts,
  shotLinesIntact,
  shotStateOf,
  samePresetImages,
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
import { managePresets } from '../presets/catalog'
import { PresetCover } from '../presets/PresetCover'
import { VisualControls } from './CreativeControls'
import { LookSwatch } from '../studio/LookSwatch'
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

/** 镜头预设的示意图。画风选项单独显示色样。 */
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
  const saveStyleCard = (title: string, text: string, images: string[] = []) => {
    const info = findNode(catalog, 'plein/style')
    if (!info) return useCanvas.getState().notify('没有风格卡节点')
    const base = nodeElement(info)
    engine.doc.undo.stopCapturing()
    const spot = freeSpotRight(engine, el.id, base.w, base.h)
    const id = engine.doc.ydoc.transact(() => {
      const card = createElement(engine.doc, {
        ...base,
        name: title,
        params: { ...base.params, description: text },
        x: Math.round(spot.x),
        y: Math.round(spot.y),
      })
      images.forEach((assetId, i) => {
        const size = { w: 180, h: 135 }
        const free = findFreeSpot(engine.doc, {
          x: spot.x,
          y: spot.y + base.h + 32 + i * 160,
          ...size,
        })
        const image = createElement(engine.doc, {
          kind: 'image',
          assetId,
          name: title + ' · 参考图 ' + (i + 1),
          ...size,
          ...free,
        })
        connect(engine.doc, [image, 'image'], [card, 'references'])
      })
      return card
    }, engine.doc.origin)
    engine.doc.undo.stopCapturing()
    setOpen(null)
    useCanvas
      .getState()
      .notify(
        images.length
          ? `风格卡「${title}」已带入 ${images.length} 张参考图`
          : `已保存风格卡「${title}」，可以继续连入参考图`,
      )
    engine.selection.set([id])
  }

  const current = open && presets.filter((p) => p.slot === open.slot)
  const selected = (slot: ShotSlot) => {
    const id = state.picks[slot]
    const live = presets.find((p) => p.slot === slot && p.id === id)
    // 旧画布只有选择编号和文字，后加的图片要明确重新选用才生效。
    const applied =
      state.applied?.[slot] ?? (live?.images?.length ? { ...live, images: undefined } : undefined)
    const outdated =
      !!id &&
      !!applied &&
      (live?.template !== applied.template || !samePresetImages(live?.images, applied.images))
    return { item: outdated ? { ...applied, id } : live, outdated }
  }
  const picked = open && state.picks[open.slot]
  const activeSelection = open && selected(open.slot)
  const styles =
    open?.slot === 'style'
      ? new Map(catalog?.presetEdits?.filter((p) => p.kind === 'style').map((p) => [p.id, p]))
      : null
  const move = selected('camera.move').item

  return (
    <div className="plein-shot-presets" data-testid="shot-presets">
      <div role="group" aria-label="镜头与风格" className="flex flex-wrap items-center gap-tight">
        {slots.map((slot) => {
          const { item: p, outdated } = selected(slot)
          const edited = !!p && !intact[slot === 'style' ? 'style' : 'camera']
          const speed =
            slot === 'camera.move' &&
            p &&
            moveTakesSpeed(p.id, p.template) &&
            state.speed &&
            state.speed !== 'normal'
              ? SPEED_OPTIONS.find((o) => o.value === state.speed)?.label
              : ''
          const art = p?.images?.[0] ? <PresetCover id={p.images[0]} /> : p && previewOf(slot, p.id)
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
                <span className="studio-direction-art" data-preset={p?.id}>
                  {art}
                </span>
              )}
              <span className="flex-none text-ink-subtle">{LABELS[slot]}</span>
              <span className="truncate">{p ? `${speed}${p.title}` : '自动'}</span>
              {outdated && !edited && <span className="flex-none text-ink-subtle">· 旧版</span>}
              {edited && <span className="flex-none text-ink-subtle">· 已改动</span>}
              <Icon name="chevronDown" size={12} />
            </button>
          )
        })}
        {pk === 'prompt' && (
          <VisualControls key={el.id} engine={engine} el={el} node={node} catalog={catalog} />
        )}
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
                {move && !moveTakesSpeed(move.id, move.template) && (
                  <p className="ui-help">当前运镜不分速度</p>
                )}
              </div>
            )}
            <div className="studio-options" data-plain={open.slot === 'style' || undefined}>
              {current.map((p) => {
                const art = p.images?.[0] ? (
                  <PresetCover id={p.images[0]} />
                ) : (
                  previewOf(open.slot, p.id)
                )
                const tone = styles && (styles.get(p.id) ?? builtinPreset(p.id))?.colors
                const active = picked === p.id && !activeSelection?.outdated
                return (
                  <button
                    key={p.id}
                    type="button"
                    className="studio-option"
                    aria-pressed={active}
                    title={
                      p.title +
                      (p.images?.length ? ' · 含 ' + p.images.length + ' 张参考图' : '') +
                      ' · ' +
                      (p.description || p.template)
                    }
                    onClick={() => {
                      change({ picks: { [open.slot]: active ? null : p.id } })
                      setOpen(null)
                    }}
                  >
                    {styles &&
                      !p.images?.length &&
                      (tone ? <LookSwatch tone={tone} /> : <Icon name="palette" size={16} />)}
                    {art && (
                      <span className="studio-option-art" data-preset={p.id}>
                        {art}
                      </span>
                    )}
                    <span className="w-full truncate">{p.title}</span>
                  </button>
                )
              })}
            </div>
            <p className="ui-help">
              {activeSelection?.outdated
                ? '保留了选用时的文字和参考图。重新选择可更新，恢复自动可移除。'
                : current.some((item) => item.images?.length)
                  ? capability === 'video.generate'
                    ? '预设参考图仅用于多模态参考模式，不会替换首尾帧。'
                    : '图片随预设一起带入。可在上方参考图菜单移除单张。'
                  : HONEST}
            </p>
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
              <Button
                variant="quiet"
                size="sm"
                onClick={() => {
                  setOpen(null)
                  managePresets(open.slot)
                }}
              >
                管理预设
              </Button>
              <Button
                variant="quiet"
                size="sm"
                onClick={() => {
                  setOpen(null)
                  managePresets(open.slot, '')
                }}
              >
                <Icon name="plus" size={14} />
                新建{LABELS[open.slot]}
              </Button>
              <span className="flex-1" />
              {open.slot === 'style' && picked && (
                <Button
                  variant="quiet"
                  size="sm"
                  title="把当前文字和参考图一起存为画布上的风格卡"
                  onClick={() => {
                    const p = activeSelection?.item
                    if (p) saveStyleCard(p.title, p.template, p.images)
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
