import type { Engine } from '@plein/canvas-core'
import { type CanvasElement, setParams } from '@plein/doc'
import {
  ASPECTS,
  type BundleSettings,
  type CreativeDesign,
  designOf,
  designSubset,
  mergeDesign,
  negativeField,
  pickShotPresets,
  presetChoice,
  shotStateOf,
  slotsFor,
  VISUAL_KEYS,
} from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { useState } from 'react'
import { adaptToModel, selectedModel } from '../../canvas/modelParams'
import { applyAspect, type NodeInfo } from '../../canvas/nodes'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Modal, ModalHeader } from '../../ui/Modal'
import { AnimatePresence } from '../../ui/motion'
import { type BundleApplication, BundlePicker, captureDesign } from '../presets/BundlePicker'
import { usePresets } from '../presets/catalog'
import { DesignFields, PresetSelect } from '../presets/PresetSelect'

type Props = { engine: Engine; el: CanvasElement; node: NodeInfo; catalog: Catalog | null }

function write({ engine, el }: Props, patch: Record<string, unknown>) {
  if (engine.doc.readOnly || !engine.doc.has(el.id)) return
  engine.doc.undo.stopCapturing()
  engine.doc.ydoc.transact(() => {
    setParams(engine.doc, el.id, patch)
    if (patch.aspectRatio) applyAspect(engine, el.id, patch.aspectRatio)
  }, engine.doc.origin)
  engine.doc.undo.stopCapturing()
}

/** 沿用镜头选择器对手改正文的保护。选用时统一处理图片、画幅、模型与参数。 */
function applyBundle(props: Props, bundle: BundleApplication) {
  const { engine, el, node, catalog } = props
  const notify = useCanvas.getState().notify
  if (!catalog) return
  const params = { ...node.defaults, ...engine.doc.get(el.id)?.params }
  const video = node.capability === 'video.generate'
  const patch: Record<string, unknown> = {
    ...(video ? bundle.video : bundle.image),
    ...(bundle.aspectRatio && { aspectRatio: bundle.aspectRatio }),
    ...(video && bundle.duration && { duration: bundle.duration }),
    creative: mergeDesign(
      designOf(params.creative),
      designSubset(bundle.design, [...VISUAL_KEYS, 'bundle']),
    ),
  }
  const picks = Object.fromEntries(
    slotsFor(node.capability).flatMap((key) =>
      bundle.design[key] ? [[key, bundle.design[key]!.id]] : [],
    ),
  )
  if (Object.keys(picks).length) {
    const updated = pickShotPresets({
      prompt: String(params.prompt ?? ''),
      state: shotStateOf(params.shotPresets),
      change: { picks },
      presets: catalog.prompts,
      capability: node.capability,
    })
    patch.shotPresets = updated.state
    patch.prompt = updated.prompt
  }
  const next = { ...params, ...patch }
  const selected = selectedModel(catalog, node, next)
  if (patch.model && !selected) return notify('组合指定的模型不可用，未套用组合')
  const { patch: fixed, notes } = adaptToModel(node, next, selected?.info)
  if (Object.keys(fixed).some((k) => Object.hasOwn(patch, k)))
    return notify('组合中有当前模型不支持的参数，未套用组合。' + notes.join('，'))
  write(props, patch.model ? { ...patch, ...fixed } : patch)
  notify(
    '已套用「' +
      bundle.design.bundle?.title +
      '」' +
      (patch.model && notes.length ? '，' + notes.join('，') : ''),
  )
}

export function VisualControls(props: Props) {
  const { node, el, engine, catalog } = props
  const [open, setOpen] = useState(false)
  const items = usePresets()
  const params = { ...node.defaults, ...el.params }
  const design = designOf(params.creative)
  const scope = node.capability === 'video.generate' ? 'video' : 'image'
  const current = VISUAL_KEYS.flatMap((key) => (design[key] ? [design[key]!.title] : []))
  const model = selectedModel(catalog, node, params)
  const close = () => setOpen(false)
  const capture = () => {
    const picks = captureDesign(design, items)
    const state = shotStateOf(params.shotPresets)
    for (const key of slotsFor(node.capability)) {
      const id = state.picks[key]
      if (id && items.some((p) => p.id === id && p.kind === key)) picks[key] = id
    }
    const bundle: BundleSettings = {
      picks,
      aspectRatio: ASPECTS.find((ratio) => ratio === params.aspectRatio),
      [scope]: {
        ...(model && { model: model.ref }),
        ...(typeof params.resolution === 'string' &&
          params.resolution && { resolution: params.resolution }),
        count: params.count,
        ...(scope === 'video' && { duration: params.duration, audio: params.audio }),
      },
    }
    return { bundle, images: design.bundle?.images }
  }
  return (
    <>
      <button
        type="button"
        className="plein-shot-chip"
        data-set={!!current.length || !!design.bundle || undefined}
        aria-expanded={open}
        aria-label="画面设定与组合"
        title={current.join(' · ') || '构图、材质、场景、人物、负面提示词与组合'}
        onClick={() => setOpen(true)}
      >
        <Icon name="presets" size={14} />
        <span>画面设定{current.length ? ' · ' + current.length : ''}</span>
        <Icon name="chevronDown" size={12} />
      </button>
      <AnimatePresence>
        {open && (
          <Modal label="画面设定与组合" onClose={close} top isolateKeys size="md">
            <ModalHeader title="画面设定与组合" onClose={close} />
            <div className="ui-scrollbar flex min-h-0 flex-col gap-group overflow-y-auto p-panel">
              <BundlePicker
                scope={scope}
                active={design.bundle}
                beforeManage={close}
                disabled={engine.doc.readOnly}
                capture={capture}
                onApply={(value) => applyBundle(props, value)}
              />
              <p className="ui-help">
                选择后立即生效。画面设定会附在正文后，可在「实际输入」核对。
                {negativeField(model?.info)
                  ? '负面提示词与手填的排除内容合并。'
                  : '当前模型使用负面提示词的正向写法。'}
              </p>
              <div className="grid grid-cols-1 gap-block sm:grid-cols-2 md:grid-cols-3">
                <DesignFields
                  keys={VISUAL_KEYS}
                  design={design}
                  disabled={engine.doc.readOnly}
                  beforeManage={close}
                  onChange={(key, p) =>
                    write(props, {
                      creative: mergeDesign(designOf(engine.doc.get(el.id)?.params?.creative), {
                        [key]: p,
                      }),
                    })
                  }
                />
              </div>
            </div>
            <footer className="flex flex-none justify-between gap-related border-t border-line px-panel py-block">
              <Button
                variant="quiet"
                disabled={engine.doc.readOnly || !Object.keys(design).length}
                onClick={() => write(props, { creative: undefined })}
              >
                清除画面设定
              </Button>
              <Button variant="primary" onClick={close}>
                完成
              </Button>
            </footer>
          </Modal>
        )}
      </AnimatePresence>
    </>
  )
}

export function SpeechControls(props: Props) {
  const { el, engine } = props
  const current = designOf(el.params?.creative).speech
  const active =
    current &&
    current.template === el.params?.instruction &&
    current.speech?.speed === el.params?.speed
  return (
    <section aria-label="配音风格" className="flex flex-col gap-tight px-4 py-2">
      <span className="text-xs text-ink-muted">配音风格</span>
      <PresetSelect
        kind="speech"
        selected={active ? current : undefined}
        disabled={engine.doc.readOnly}
        placeholder={current && !active ? '已手动调整' : '选择配音风格'}
        onChange={(p) => {
          if (p?.speech) {
            const creative: CreativeDesign = { speech: presetChoice(p) }
            write(props, { creative, instruction: p.template, speed: p.speech.speed })
          } else if (active) write(props, { creative: undefined, instruction: '', speed: 1 })
        }}
      />
      {active && <p className="ui-help">{current.template}</p>}
    </section>
  )
}
