import { composingKey } from '@plein/canvas-core/keyboard'
import type { Engine } from '@plein/canvas-core'
import { type CanvasElement, primaryResult, setParam } from '@plein/doc'
import {
  ASSET_NODE_TYPES,
  firstPlaceholder,
  presetsFor,
  type VideoMode,
  voiceOf,
} from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useEngineVersion, useFollow } from '../../canvas/hooks'
import { canvasBottomSpace, placeGeneratorPanel } from '../../canvas/floatingPanel'
import { adaptToModel, constrainFields, selectedModel } from '../../canvas/modelParams'
import {
  applyAspect,
  aspectKey,
  fieldsOf,
  findNode,
  isPure,
  type NodeInfo,
  promptKey,
  upstreams,
  validate,
} from '../../canvas/nodes'
import { nodeRegistration } from '../../canvas/node-registry'
import { cancelNode, runNode } from '../runs/run'
import { cancelRequestKey, useCancelRequests } from '../runs/cancelRequests'
import { runRequestKey, useRunRequests } from '../runs/runRequests'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { withShortcut } from '../../ui/keys'
import { mediaOf } from '../../canvas/grid'
import { ResultActions } from '../../shell/ResultBar'
import { UploadMedia } from '../external-canvas/UploadMedia'
import { AssetDownloadButton } from '../../shell/AssetDownloadButton'
import { type ObjectSchema, SchemaForm } from '../../ui/SchemaForm'
import { InputPreview, issueText, useInputPreview } from './InputPreview'
import { optionRecord, replaceModelOptions } from './modelOptions'
import { ContinuedFrom } from './ContinuedFrom'
import { MaskField } from './MaskField'
import { Inputs } from './Inputs'
import { VoiceName } from './VoiceName'
import { LibrarySave } from './LibrarySave'
import { ModelPicker } from './ModelPicker'
import { ModePicker } from './ModePicker'
import { SpeechInstruction } from './SpeechInstruction'
import { countUnit, isMainField, type ModelOptions, ParamsPill } from './ParamsPill'
import { ShotPresets } from './ShotPresets'
import { SpeechControls } from './CreativeControls'
import { NameField } from './NameField'
import { PromptBox } from './PromptBox'
import { runBlockReason, runDisabled as runDisabledState } from './runBlock'
import { planPendingRun, type PendingRunIntent } from './pendingRun'
import { previewInputKey, referenceModeOf } from './previewKey'
import { PromptTools } from './PromptTools'
import { RecipeLibrary } from './RecipeLibrary'
import { CharacterImageArchiveButton } from '../library/ArchiveCharacterImage'
import { saveElementName } from '../../canvas/rename'
import { Icon } from '../../ui/icons'

/** 生成节点需要提示词和输入预览；只有入口的节点使用紧凑面板。 */
const EDITOR_W = 840
const EDITOR_H = 360
/** 台词、音效和配乐只有几行文字，矮面板给画布多留空间；长文本用「放大编辑」 */
const AUDIO_EDITOR_H = 292
/** 设定卡通常只有几句描述 */
const ASSET_EDITOR_H = 340
/** 没有提示词的节点（剪辑、样片）只有入口和参数 */
const ENTRY_EDITOR_H = 248
const isAudioNode = (node: NodeInfo) => !!node.capability?.startsWith('audio.')
const ASSET_EDITOR_W = 720
const INLINE_EDITOR_W = 640
/** 面板离左右浮层、顶栏的间距（--chrome-inset）与顶栏占用高度（--chrome-top） */
const PANEL_INSET = 12
const PANEL_TOP = 60
/** 需要平移相机时的等待时间：略长于双击间隔，让双击先完成 */
const PAN_DELAY_MS = 320

// 面板在选中节点的那次按下之后才挂载：按住未选中的节点直接拖时，挂载那一刻指针已经按着，
// 面板自己的 pointerdown 监听收不到这次按下，所以在模块里记下当前按着的指针。
const heldPointers = new Set<number>()
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', (e) => heldPointers.add(e.pointerId), true)
  for (const type of ['pointerup', 'pointercancel'] as const)
    window.addEventListener(type, (e) => heldPointers.delete(e.pointerId), true)
  // 松开发生在窗口外又没送达时，不能让面板一直停在等待平移的透明状态
  window.addEventListener('blur', () => heldPointers.clear())
}
/** 默认面板高度随窗口增长的上限：再大的窗口也留出上半屏看画布。 */
const EDITOR_MAX_H = 512
/** 正常窗口为作品保留超过半屏的空间，长提示词可单独展开。 */
const EDITOR_WINDOW_RATIO = 0.44

export function Generator() {
  const engine = useCanvas((s) => s.engine)
  if (!engine) return null
  return <GeneratorHost engine={engine} />
}

function GeneratorHost({ engine }: { engine: Engine }) {
  useEngineVersion(engine)
  const catalog = useCatalog((s) => s.catalog)
  const ids = engine.selection.values()
  const el = ids.length === 1 ? engine.scene.get(ids[0]!) : undefined
  const node = el?.kind === 'node' ? findNode(catalog, el.nodeType) : undefined
  if (!el || !node) return null
  const registered = nodeRegistration(node.type)?.editor
  if (el.locked || engine.doc.readOnly)
    return registered?.lockedEntry ? registered.lockedEntry({ engine, el }) : null
  // 特殊节点的尺寸在注册表里登记；其余按形态取（资产卡宽、纯文本窄、默认标准宽）。
  // 默认面板标记 grow：高度随窗口增长，长提示词的编辑区能占到剩余高度。
  const height = !promptKey(node)
    ? ENTRY_EDITOR_H
    : isAudioNode(node)
      ? AUDIO_EDITOR_H
      : ASSET_NODE_TYPES.has(node.type)
        ? ASSET_EDITOR_H
        : undefined
  const size = registered?.size ?? {
    width: ASSET_NODE_TYPES.has(node.type)
      ? ASSET_EDITOR_W
      : isPure(node)
        ? INLINE_EDITOR_W
        : EDITOR_W,
    height: height ?? EDITOR_H,
    grow: height === undefined,
  }
  const content = registered?.content
  return (
    <NodeBelow engine={engine} nodeId={el.id} title={el.name ?? node.title} size={size}>
      {content ? (
        content({ engine, el })
      ) : (
        <GeneratorPanel key={el.id} engine={engine} el={el} node={node} catalog={catalog} />
      )}
    </NodeBelow>
  )
}

/**
 * 节点编辑器的放置：下方放得下放下方，否则上方，都不够就让相机平移，
 * 平移也不够时压住节点下半部（留出输出端口）。相机变化时只更新锚点；
 * 浮在画布上的底栏、侧栏与右侧浮层作为边距，面板不会被它们遮住。
 */
function NodeBelow({
  engine,
  nodeId,
  title,
  size,
  children,
}: {
  engine: Engine
  nodeId: string
  title: string
  size: { width: number; height: number; grow?: boolean }
  children: ReactNode
}) {
  /** 以当前相机（加上平移过渡尚未走完的部分）为准算出面板位置。 */
  const plan = (pending: { x: number; y: number }) => {
    const rect = engine.doc.worldRect(nodeId)
    if (!rect) return null
    const tl = engine.worldToClient(rect.x, rect.y)
    const br = engine.worldToClient(rect.x + rect.w, rect.y + rect.h)
    const { insets } = engine.camera
    const bounds = {
      left: insets.left + PANEL_INSET,
      right: window.innerWidth - insets.right - PANEL_INSET,
      top: Math.max(insets.top, PANEL_TOP),
      bottom: window.innerHeight - canvasBottomSpace(window.innerWidth, insets.left).generator,
    }
    // 默认生成面板（grow）高度随窗口增长（上限 EDITOR_MAX_H）：几百到上千字的长提示词
    // 在编辑区内部滚动，而不是把面板压成几行；登记过专属尺寸的面板保持声明值。
    const desired = size.grow
      ? Math.max(
          size.height,
          Math.min(Math.round((window.innerHeight * EDITOR_WINDOW_RATIO) / 4) * 4, EDITOR_MAX_H),
        )
      : size.height
    return placeGeneratorPanel({
      node: {
        left: tl.x + pending.x,
        top: tl.y + pending.y,
        right: br.x + pending.x,
        bottom: br.y + pending.y,
      },
      bounds,
      width: size.width,
      height: desired,
    })
  }
  const place = () => {
    const pending = engine.glideRemaining
    const next = plan(pending)
    if (!next) return null
    // 相机还在平移时，面板跟着节点走向最终位置，不在途中翻来翻去。
    return {
      left: next.left - pending.x,
      top: next.top - pending.y,
      width: next.width,
      height: next.height,
      maxHeight: next.height,
    }
  }
  // 新建节点或选中节点后，节点与面板超出可见区域就平滑平移进来。
  // 需要平移时先等一个双击间隔：双击节点（播放、编辑）的第二下不能落在被推走的画面上，
  // 这段时间面板透明且不拦截指针（data-pending），平移开始后再显示，随节点一起滑进位置。
  const [armed, setArmed] = useState(false)
  // oxlint-disable react-hooks/exhaustive-deps -- 只在换节点时检查一次，之后由用户控制相机
  useLayoutEffect(() => {
    const { x, y } = plan({ x: 0, y: 0 })?.pan ?? { x: 0, y: 0 }
    if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) {
      setArmed(true)
      return
    }
    setArmed(false)
    // 等待期间用户自己动了相机：说明他有别的打算，放弃这次自动平移，面板照常显示。
    // 又按下了指针（双击的第二下、开始拖动）：先暂停，松开后重新计时，
    // 不能在拖动到一半时把相机推走。
    let timer = 0
    const start = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        cleanup()
        const again = plan({ x: 0, y: 0 })?.pan ?? { x: 0, y: 0 }
        engine.glideBy(again.x, again.y)
        setArmed(true)
      }, PAN_DELAY_MS)
    }
    const pause = () => window.clearTimeout(timer)
    const giveUp = () => {
      pause()
      cleanup()
      setArmed(true)
    }
    const offCamera = engine.camera.onChange(giveUp)
    window.addEventListener('pointerdown', pause, true)
    window.addEventListener('pointerup', start, true)
    window.addEventListener('pointercancel', start, true)
    const cleanup = () => {
      offCamera()
      window.removeEventListener('pointerdown', pause, true)
      window.removeEventListener('pointerup', start, true)
      window.removeEventListener('pointercancel', start, true)
    }
    // 指针还按着（正在拖刚选中的节点）就等松开再计时，否则平移会在拖动途中推走相机、打断拖动
    if (heldPointers.size === 0) start()
    // 面板关闭（取消选中、换节点）后不再继续推相机，避免点空白处时画布还在漂
    return () => {
      pause()
      cleanup()
      engine.stopGlide()
    }
  }, [engine, nodeId])
  // oxlint-enable react-hooks/exhaustive-deps
  const ref = useFollow<HTMLElement>(engine, place)
  const style = place()
  if (!style) return null
  const placement = plan(engine.glideRemaining)?.placement ?? 'below'
  return (
    <aside
      ref={ref}
      aria-label="节点编辑器"
      data-testid="node-editor"
      data-placement={placement}
      className="plein-node-editor pointer-events-auto fixed z-20 flex min-h-0 flex-col overflow-hidden rounded-canvas-card border border-line bg-surface"
      data-pending={armed ? undefined : ''}
      style={armed ? style : { ...style, opacity: 0 }}
    >
      <Button
        variant="quiet"
        size="sm"
        iconOnly
        className="absolute top-2 right-3 z-10"
        aria-label="关闭节点编辑器"
        title={`关闭${title}编辑器`}
        onClick={() => engine.selection.set([])}
      >
        <Icon name="x" size={14} />
      </Button>
      {children}
    </aside>
  )
}

export function GeneratorPanel({
  engine,
  el,
  node,
  catalog,
}: {
  engine: Engine
  el: CanvasElement
  node: NodeInfo
  catalog: Catalog | null
}) {
  const [more, setMore] = useState(false)
  const canvasId = useCanvas((s) => s.canvasId)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const params = { ...node.defaults, ...el.params }
  const ak = aspectKey(node)
  const set = (key: string, value: unknown) => {
    setParam(engine.doc, el.id, key, value)
    if (key === ak) applyAspect(engine, el.id, value)
  }
  const pk = promptKey(node)
  const model = selectedModel(catalog, node, params)
  const ups = upstreams(engine, el.id, catalog)
  const pure = isPure(node)
  // 节点专属的编辑入口（编辑分镜表、打开 3D 构图等）在注册表里登记
  const entry = nodeRegistration(node.type)?.editor?.panel
  // 生成前的实际输入：所有要跑的节点都要（插件节点可能没有 capability，
  // 但服务端照样能准备输入；不取预览，生成按钮就一直是禁用的）
  // 参考模式：图片生成，或参考模式的多模态视频；引用绑定按它的语义遮蔽
  const referenceMode = referenceModeOf(node.capability, params)
  const input = useInputPreview(engine, !pure ? canvasId : null, el.id, referenceMode)
  const imageReferences =
    !input.stale && !input.loading && !input.error && input.data
      ? (input.data.inputs.references?.filter((value) => value.type === 'image').length ?? 0)
      : (ups.get('references')?.length ?? 0)
  const hiddenInstruction =
    node.capability === 'audio.speech' &&
    model?.info.limits?.instruction === false &&
    typeof params.instruction === 'string' &&
    params.instruction.trim() !== ''
  // 选项和范围跟着所选模型走，模型不支持的参数不显示
  const fields = constrainFields(
    node,
    fieldsOf(node).filter(([, f]) => f.widget !== 'hidden'),
    model?.info.limits,
    params,
    imageReferences,
    model?.info,
  )
  // 换模型时自动校正了哪些参数
  const [notes, setNotes] = useState<string[]>([])
  // oxlint-disable react-hooks/exhaustive-deps -- 换节点时清空
  useEffect(() => setNotes([]), [el.id])
  // oxlint-enable react-hooks/exhaustive-deps
  const optionsKey = fieldsOf(node).find(([, f]) => f.widget === 'modelOptions')?.[0]
  const rawOptions = optionsKey ? params[optionsKey] : undefined
  const allOptions = optionRecord(rawOptions)
  // 没有专属表单的模型也可能读到旧参数；仍需提供显式恢复入口。
  const storedOptions =
    rawOptions !== undefined &&
    (!rawOptions ||
      typeof rawOptions !== 'object' ||
      Array.isArray(rawOptions) ||
      (model?.ref && Object.hasOwn(allOptions, model.ref)))
  const modelOptions: ModelOptions | undefined =
    optionsKey && model?.ref && (model.info.optionsSchema || storedOptions)
      ? {
          title: model.info.title,
          schema: (model.info.optionsSchema ?? { properties: {} }) as ObjectSchema,
          value: optionRecord(allOptions[model.ref]),
          readValue: () =>
            optionRecord(optionRecord(engine.doc.get(el.id)?.params?.[optionsKey])[model.ref]),
          onChange: (next: Record<string, unknown>) => {
            const value = replaceModelOptions(
              engine.doc.get(el.id)?.params?.[optionsKey],
              model.ref,
              next,
            )
            // 勾选草稿模式时把分辨率收敛到 480p：平台只接受这一组合，别等运行才被挡下
            const { patch, notes: fixed } = adaptToModel(
              node,
              { ...params, [optionsKey]: value },
              model.info,
              imageReferences,
            )
            for (const [k, v] of Object.entries(patch)) if (k !== optionsKey) set(k, v)
            if (fixed.length) setNotes((current) => [...current, ...fixed])
            set(optionsKey, value)
          },
        }
      : undefined
  const main = fields.filter(([k, f]) => k !== pk && f.widget !== 'videoMode' && isMainField(k, f))
  const rest = Object.fromEntries(
    fields.filter(([k, f]) => k !== pk && f.widget !== 'videoMode' && !isMainField(k, f)),
  )
  const modeField = fields.find(([, f]) => f.widget === 'videoMode')
  const presets = presetsFor(catalog?.prompts ?? [], node)
  // 调模型的节点必须等这份实际输入；执行器节点（插件节点等）没有模型能力，
  // 服务端可能备不出实际输入，这时照样能生成，不因为等它把按钮卡住。
  const requiresInput = !pure && !!node.capability
  // 必需参考用不上这类问题只有服务端准备过才知道；输入刚改、还在重新准备时先不拦
  const blocked =
    !input.loading && !input.error && input.data?.blocked.length
      ? issueText(input.data.blocked).join('；')
      : null
  const own = validate(node, el, ups, catalog, engine.doc)
  const problem = own ?? blocked
  // 只差提示词时不在底栏重复说（输入框的占位文字已经在说），按钮的悬停提示照常给原因
  const onlyPromptMissing =
    !!own &&
    !!pk &&
    !validate(node, { ...el, params: { ...el.params, [pk]: '-' } }, ups, catalog, engine.doc)
  const running = el.run?.status === 'running' || el.run?.status === 'queued'
  const submitting = useRunRequests((s) => s.pending.has(runRequestKey(canvasId, el.id)))
  const awaitingAcceptance = submitting && !running
  const canceling = useCancelRequests((s) =>
    s.pending.has(cancelRequestKey(canvasId, el.id, el.run?.id)),
  )
  const modelField = main.find(([, f]) => f.widget === 'model')
  // 画幅放最前：摘要读起来是“16:9 · 5s”
  const paramFields = main
    .filter(([, f]) => f.widget !== 'model')
    .sort(([a], [b]) => Number(b === ak) - Number(a === ak))
  const countField = fieldsOf(node).find(([k]) => k === 'count')
  const hasParams = paramFields.length > 0 || Object.keys(rest).length > 0 || !!modelOptions
  const runLabel = running ? '取消' : el.results?.length ? '重新生成' : '生成'
  // 按钮被禁用时把原因写清楚：只有校验问题会显示在面板上，
  // 其余（正在提交、实际输入还没备好、输入已过期重算）不写就只剩一个点不动的按钮。
  const blockInput = {
    canceling,
    awaitingAcceptance,
    problem,
    running,
    requiresInput,
    loading: input.loading,
    hasInput: !!input.data?.inputHash,
    stale: input.stale,
    error: !!input.error,
    syncPending: input.syncPending,
  }
  const blockReason = runBlockReason(blockInput)
  const runDisabled = runDisabledState(blockInput)
  // 只差实际输入这一种（没有校验问题、任务没在跑），才需要在面板上说明
  const inputWaiting =
    !running &&
    !problem &&
    (input.syncPending ||
      input.stale ||
      (requiresInput && !input.loading && !input.data?.inputHash))

  // 双击节点、套用预设后聚焦提示词；有【占位】时选中第一个，直接打字替换
  useEffect(() => {
    const focus = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== el.id) return
      // 迟到的编辑请求不能把焦点从后来打开的面板抢回背景画布。
      if (
        document.querySelector(
          '[role="dialog"]:not([data-plein-exiting]), [role="alertdialog"]:not([data-plein-exiting])',
        )
      )
        return
      focusPrompt()
    }
    window.addEventListener('plein:focus-generator', focus)
    return () => window.removeEventListener('plein:focus-generator', focus)
  }, [el.id])
  function focusPrompt() {
    if (
      document.querySelector(
        '[role="dialog"]:not([data-plein-exiting]), [role="alertdialog"]:not([data-plein-exiting])',
      )
    )
      return
    const ta = promptRef.current
    if (!ta) return
    ta.focus()
    const hole = firstPlaceholder(ta.value)
    if (hole) ta.setSelectionRange(hole.start, hole.end)
  }

  // 已有结果时，预设、生成视频、宫格切分、下载、全屏放在第一行右侧
  const media = running ? null : mediaOf(el)
  const result = running ? undefined : primaryResult(el)
  const audio = result?.value.type === 'audio' ? result : undefined
  const actions = media ? (
    <>
      <ResultActions
        key={`actions:${media.assetId}`}
        engine={engine}
        el={el}
        media={{
          ...media,
          compositionSource:
            result?.value.type === media.kind && result.value.assetId === media.assetId
              ? result.value.compositionSource
              : undefined,
        }}
        catalog={catalog}
        remote={!!canvasId}
        variant="inline"
      />
      {canvasId && <CharacterImageArchiveButton engine={engine} el={el} canvasId={canvasId} />}
    </>
  ) : result ? (
    <>
      {audio && audio.value.type === 'audio' && !engine.doc.readOnly && (
        <UploadMedia
          assetId={audio.value.assetId}
          name={el.name ?? node.title}
          className="ui-btn ui-btn-quiet ui-btn-sm ui-icon-btn"
        />
      )}
      {audio && audio.value.type === 'audio' && (
        <AssetDownloadButton
          engine={engine}
          elementId={el.id}
          assetId={audio.value.assetId}
          name={el.name ?? node.title}
          className="ui-btn ui-btn-quiet ui-btn-sm ui-icon-btn"
          iconOnly
        />
      )}
      <Button
        variant="quiet"
        size="sm"
        iconOnly
        aria-label="全屏查看"
        title="全屏查看"
        onClick={() =>
          useCanvas.getState().view({
            kind: 'result',
            nodeId: el.id,
            resultId: result.id,
            name: el.name ?? node.title,
          })
        }
      >
        <Icon name="expand" size={14} />
      </Button>
    </>
  ) : null

  const run = () => {
    if (canceling || awaitingAcceptance || running) return false
    // 带上用户看到的实际输入：提交时输入已经变了就不运行，换成新的预览
    if (problem) return false
    // 本机改动还没到服务端：服务端会拒绝，也不该把本机的输入当成已提交的输入
    if (input.syncPending) return false
    // 实际输入还在准备或已经过期：这时提交会被服务端判成输入已变，
    // 白跑一次还把这次生成丢掉。等新的实际输入备好再提交。
    // 刷新失败除外：这时拿不到新的实际输入，锁死生成会让用户动不了，
    // 照旧提交，由服务端判成输入已变后带回新的实际输入。
    if (input.loading || (input.stale && !input.error)) return false
    // 调模型的节点要有实际输入才能提交；执行器节点没有也照样能生成。
    if (requiresInput && !input.data?.inputHash) return false
    void runNode(
      el.id,
      input.data?.inputHash
        ? { expect: input.data.inputHash, onChanged: input.setData }
        : undefined,
    )
    return true
  }

  // 按钮或快捷键比实际输入备好更早触发：记下这次生成，绑定点击时的输入，
  // 备好后只有输入没变才提交。用户随后改了输入，那次点击就不再算数。
  const [intent, setIntent] = useState<PendingRunIntent | null>(null)
  const [intentNote, setIntentNote] = useState<string | null>(null)
  const intentNode = { canvasId, nodeId: el.id }
  // 每次渲染后按最新状态判一次：这里读的值很多（输入摘要、加载、过期、错误、运行中），
  // 列全依赖等于每次渲染都跑；记录下来的意图只在满足条件时才提交或作废。
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    const decision = planPendingRun({
      intent,
      canvasId,
      nodeId: el.id,
      key: input.inputKey,
      loading: input.loading,
      stale: input.stale,
      syncPending: input.syncPending,
      error: !!input.error,
      hasInput: !!input.data?.inputHash,
      requiresInput,
      problem,
      running,
    })
    if (decision.kind === 'submit') {
      if (run()) {
        setIntent(null)
        setIntentNote(null)
      }
    } else if (decision.kind === 'cancel') {
      setIntent(null)
      setIntentNote(decision.reason)
    }
  })
  // 换节点 / 换画布后旧的回执不能补提
  useEffect(() => {
    setIntent(null)
    setIntentNote(null)
  }, [canvasId, el.id])

  /** 输入还在准备时按下：记下这一次，等它备好、且输入没变时再提交 */
  const requestRun = () => {
    if (run()) {
      setIntent(null)
      setIntentNote(null)
      return
    }
    if (canceling || awaitingAcceptance || running || problem || input.syncPending) return
    if (!input.loading && !input.stale && !(requiresInput && !input.data?.inputHash)) return
    // 已经记着同一个节点的这次生成：重复点击不叠加成两次
    setIntent((current) =>
      current?.canvasId === intentNode.canvasId && current.nodeId === el.id
        ? current
        : { ...intentNode, key: previewInputKey(engine, el.id, { referenceMode }) },
    )
    setIntentNote('已记下这次生成，实际输入准备好后自动提交。')
  }

  return (
    <section
      aria-label={`${node.title} 生成器`}
      data-testid="generator"
      data-compact="false"
      className="plein-generator pointer-events-auto flex min-h-0 flex-1 flex-col overflow-hidden"
      onKeyDown={(e) => {
        if (composingKey(e.nativeEvent)) return
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault()
          if (!e.repeat && !pure) requestRun()
        }
      }}
    >
      <NameField
        value={el.name ?? node.title}
        onChange={(name) => {
          if (engine.doc.readOnly) {
            useCanvas.getState().notify('画布已变为只读，名称未保存')
            return false
          }
          return saveElementName(engine, el.id, name)
        }}
        hint="改名时同步当前画布引用"
        trailing={
          <>
            {canvasId && ASSET_NODE_TYPES.has(node.type) && <LibrarySave engine={engine} el={el} />}
            {actions && (
              <div
                role="toolbar"
                aria-label="结果操作"
                className="flex min-w-0 flex-wrap items-center justify-end gap-tight"
              >
                {actions}
              </div>
            )}
          </>
        }
      />
      <div className="plein-generator-body ui-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto">
        {node.inputs.length > 0 && (
          <Inputs
            engine={engine}
            el={el}
            node={node}
            ups={ups}
            prepared={input.data}
            preparing={input.loading || input.stale || !!input.error}
            preparationError={!!input.error}
            toolbar={
              presets.length > 0 ? (
                <RecipeLibrary key={el.id} engine={engine} el={el} node={node} />
              ) : undefined
            }
          />
        )}
        <ContinuedFrom engine={engine} el={el} />
        {entry?.({ engine, el, canvasId, ups })}
        {node.capability === 'image.edit' && (
          <MaskField engine={engine} el={el} source={ups.get('image')?.[0]} />
        )}
        {pk && pure && (
          <div className="px-4 pt-3 pr-12 text-xs font-medium text-ink-subtle">正文</div>
        )}
        {pk && (
          <PromptBox
            ref={promptRef}
            engine={engine}
            selfId={el.id}
            prepared={input.data}
            preparing={input.loading || input.stale || !!input.error}
            preparationError={!!input.error}
            value={String(params[pk] ?? '')}
            presets={presets}
            onPreset={(p) => {
              if (
                node.inputs.some((input) => input.type === 'image') &&
                (p.images?.length || params.recipeImages)
              )
                set('recipeImages', p.images?.length ? [...p.images] : undefined)
              for (const [k, v] of Object.entries(p.params ?? {})) {
                if (fields.some(([f]) => f === k)) set(k, v)
              }
            }}
            placeholder={
              fields.find(([k]) => k === pk)?.[1].placeholder ??
              (pure
                ? '写下文本'
                : `描述你想生成的内容，@ 引用角色或场景${presets.length ? '，行首 / 选预设' : ''}`)
            }
            onChange={(v) => set(pk, v)}
          />
        )}
        {node.type === 'plein/speech' && (
          <SpeechControls engine={engine} el={el} node={node} catalog={catalog} />
        )}
        {pure && Object.keys(rest).length > 0 && (
          <div className="px-4 pb-3">
            <Button
              onClick={() => setMore(!more)}
              variant="quiet"
              size="sm"
              className="-ml-related"
              aria-expanded={more}
            >
              {more ? '收起设置' : '更多设置'}
              <span className={`transition-transform ${more ? 'rotate-180' : ''}`}>
                <Icon name="chevronDown" size={14} />
              </span>
            </Button>
            {more && (
              <div className="pt-2">
                <SchemaForm
                  dense
                  schema={{ properties: rest }}
                  value={params}
                  readValue={() => engine.doc.get(el.id)?.params ?? {}}
                  onChange={(next) => {
                    for (const k of Object.keys(rest)) if (next[k] !== params[k]) set(k, next[k])
                  }}
                />
              </div>
            )}
          </div>
        )}
      </div>
      {!pure && (
        // 镜头与风格、实际输入和生成工具栏固定在底部，正文再长也不用滚动去找。
        <footer className="plein-generator-footer flex flex-col gap-1 px-4 py-2">
          <div className="plein-generator-inspectors">
            {pk && (
              <ShotPresets engine={engine} el={el} node={node} catalog={catalog} promptKey={pk} />
            )}
            <InputPreview
              engine={engine}
              el={el}
              node={node}
              data={input.data}
              loading={input.loading}
              error={input.error}
              syncPending={input.syncPending}
              onRetry={input.retry}
            />
          </div>
          {hiddenInstruction && (
            <SpeechInstruction
              doc={engine.doc}
              nodeId={el.id}
              instruction={String(params.instruction)}
              focusPrompt={focusPrompt}
            />
          )}
          {notes.length > 0 && !problem && (
            <p className="text-xs text-ink-subtle">{notes.join('；')}</p>
          )}
          {((problem && !onlyPromptMissing) || (!running && el.run?.status === 'failed')) && (
            <p
              className={`line-clamp-2 text-xs ${problem ? 'text-warning' : 'text-danger'}`}
              title={problem ?? el.run?.error ?? undefined}
            >
              {problem ??
                `上次生成失败：${(el.run?.error ?? '生成失败').replace(/[。.]+$/, '')}。此为历史结果，当前输入请以「实际输入」为准。`}
            </p>
          )}
          <div className="plein-generator-toolbar">
            <div className="plein-generator-models">
              {modelField && (
                <ModelPicker
                  value={String(params[modelField[0]] ?? '')}
                  node={node}
                  catalog={catalog}
                  onChange={(v) => {
                    const next = { ...params, [modelField[0]]: v }
                    const { patch, notes } = adaptToModel(
                      node,
                      next,
                      selectedModel(catalog, node, next)?.info,
                      imageReferences,
                    )
                    set(modelField[0], v)
                    for (const [k, value] of Object.entries(patch)) set(k, value)
                    setNotes(notes)
                  }}
                />
              )}
              {modeField && (
                <ModePicker
                  value={params[modeField[0]] as VideoMode}
                  images={ups.get('images')?.length ?? 0}
                  videos={ups.get('videos')?.length ?? 0}
                  audios={ups.get('audios')?.length ?? 0}
                  allowedModes={model?.info.limits?.videoModes}
                  onChange={(v) => set(modeField[0], v)}
                />
              )}
            </div>
            <div className="plein-generator-controls">
              <div className="min-w-0">
                {hasParams && (
                  <ParamsPill
                    fields={paramFields}
                    rest={rest}
                    params={params}
                    readParams={() => engine.doc.get(el.id)?.params ?? {}}
                    aspect={ak}
                    lead={
                      node.capability === 'audio.speech' ? (
                        // 音色可能由角色卡带入：有准备好的实际输入时以它为准
                        <VoiceName voice={input.data?.voice ?? voiceOf(params.voice)} />
                      ) : undefined
                    }
                    options={modelOptions}
                    // 模型只能出 1 张时张数不可选，摘要里照样写出来
                    fixed={
                      countField && !paramFields.some(([k]) => k === 'count')
                        ? [`1 ${countUnit(countField[1])}`]
                        : []
                    }
                    onChange={set}
                  />
                )}
              </div>
              <div className="flex shrink-0 items-center justify-end gap-2">
                {pk && (
                  <PromptTools
                    engine={engine}
                    elId={el.id}
                    promptKey={pk}
                    text={String(params[pk] ?? '')}
                    node={node}
                    catalog={catalog}
                  />
                )}
                <Button
                  onClick={running ? () => void cancelNode(el.id, el.run?.id) : requestRun}
                  disabled={runDisabled}
                  aria-busy={canceling || awaitingAcceptance}
                  title={blockReason ?? (running ? runLabel : withShortcut(runLabel, 'mod+enter'))}
                  aria-label={runLabel}
                  variant={running ? 'secondary' : 'primary'}
                  iconOnly
                  className="size-8 shrink-0 rounded-lg"
                >
                  {canceling || awaitingAcceptance ? (
                    <span className="ui-spinner size-3" />
                  ) : (
                    <Icon name={running ? 'stop' : 'arrowUp'} size={running ? 14 : 16} />
                  )}
                </Button>
              </div>
            </div>
          </div>
          {canceling && (
            <p role="status" className="text-xs text-ink-muted">
              正在停止任务…
            </p>
          )}
          {awaitingAcceptance && (
            <p role="status" className="text-xs text-ink-muted">
              正在提交生成请求…
            </p>
          )}
          {/* 实际输入还没备好或已过期：按钮是禁用的，不说清楚就只剩一个点不动的按钮 */}
          {!canceling && !awaitingAcceptance && inputWaiting && (
            <p role="status" className="text-xs text-ink-muted">
              {blockReason}
            </p>
          )}
          {intentNote && !inputWaiting && (
            <p role="status" className="text-xs text-ink-muted">
              {intentNote}
            </p>
          )}
        </footer>
      )}
    </section>
  )
}
