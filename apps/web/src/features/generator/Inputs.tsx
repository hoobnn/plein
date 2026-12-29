import { ReferenceTile, TextChip } from './ReferenceTile'
import type { Engine } from '@plein/canvas-core'
import {
  type CanvasElement,
  connect,
  elementPorts,
  inputEdges,
  removeEdges,
  reorderInputs,
  setParam,
  setParams,
  replaceInput,
} from '@plein/doc'
import type { InputReferenceOrigin, InputSentReference, PreparedInput } from '@plein/protocol'
import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  PointerSensor,
  rectIntersection,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { SortableContext, horizontalListSortingStrategy } from '@dnd-kit/sortable'
import {
  parseModelRef,
  referenceLabelStyle,
  referenceMediaLabel,
  type ReferenceIdentity,
} from '@plein/plugin-sdk'
import { filterReferenceCandidates, referenceCandidates } from './referenceCandidates'
import { type LinkedReference, referenceLink, unsentReferences } from './referenceLinks'
import { submittedMedia } from './submittedMedia'
import { bindReferenceName, referenceName, replaceReferenceName } from './referenceNames'
import { RoleReferencePicker, RoleReferencePopover, useRoleViews } from './RoleReferencePicker'
import { removePresetImage, VIDEO_MODE_LABELS } from '@plein/nodes'
import { useRef, useState } from 'react'
import { importFiles } from '../../canvas/import'
import { beginImport } from '../../canvas/importProgress'
import { selectedModel } from '../../canvas/modelParams'
import { outlineFullTitle } from '../../canvas/outline'
import { fieldsOf, upstreams, type NodeInfo, type Upstream } from '../../canvas/nodes'
import { assetUrls } from '../../api/client'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'
import { Icon } from '../../ui/icons'
import { Popover } from '../../ui/Popover'
import { AnimatePresence } from '../../ui/motion'
import { Select } from '../../ui/Select'

type InputPort = NodeInfo['inputs'][number]

/** 上传的素材放在节点左侧多远（世界坐标） */
const UPLOAD_OFFSET = 420

const MEDIA_KIND_LABELS = { image: '图片', video: '视频', audio: '音频' } as const

/** 顶部列表按媒体类型分别计数，和各类上限各自对比。 */
function countByKind(items: InputSentReference[]) {
  const counts = { image: 0, video: 0, audio: 0 }
  for (const item of items) counts[item.kind ?? 'image']++
  return counts
}

/**
 * 图片 / 视频 / 音频在最终提示词里的编号写法：图片节点写「图1」，
 * MiniMax 写「图片1」「视频1」，方舟系写「@图片1」「@视频1」，万相写「图1」「视频1」。
 */
function mediaToken(
  node: NodeInfo,
  params: Record<string, unknown> | undefined,
  type: 'image' | 'video' | 'audio',
  index: number,
) {
  const model = parseModelRef(String(params?.model ?? ''))
  return referenceMediaLabel(
    referenceLabelStyle(node.capability, model?.provider, model?.model),
    type,
    index,
  )
}

/**
 * 连入的素材（生成器顶部那一排）：参考图 / 首尾帧是带编号的缩略图，
 * 还能再连的输入给一个「+ 参考图」按钮，点一下直接上传并连上；上游文本是一行小标签。
 */
export function Inputs({
  engine,
  el,
  node,
  ups,
  prepared,
  preparing,
  preparationError,
  toolbar,
}: {
  engine: Engine
  el: CanvasElement
  node: NodeInfo
  ups: Map<string, Upstream[]>
  prepared?: PreparedInput | null
  preparing?: boolean
  preparationError?: boolean
  toolbar?: React.ReactNode
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  // 拖拽换序：拖动过程中不写文档，只在放下时调用一次 move（单个撤销分组）；Esc 取消由 DndContext 处理。
  // 预览按钮本身就是拖把手（与旧的原生 draggable 一致），distance 门槛保证点击预览不受影响；
  // 拖拽/取消后同一次按压的落点点击由库抑制（激活期间在 document 捕获阶段拦截 click，结束 50ms 后移除）。
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }))
  const [target, setTarget] = useState<{ port: InputPort; edgeId?: string } | null>(null)
  const [replacing, setReplacing] = useState<{ port: InputPort; edgeId: string } | null>(null)
  const [addAnchor, setAddAnchor] = useState<HTMLButtonElement | null>(null)
  const [canvasAnchor, setCanvasAnchor] = useState<HTMLButtonElement | null>(null)
  const [canvasQuery, setCanvasQuery] = useState('')
  // 从参考瓦片、占位打开的单个角色选择器
  /** 选图弹层挂在整排参考图上：选图会增删瓦片、换掉组长，挂在名字上会跟着跳或被关掉 */
  const referenceRow = useRef<HTMLDivElement>(null)
  const [rolePicker, setRolePicker] = useState<{ anchor: HTMLElement; elementId: string } | null>(
    null,
  )
  const roles = useRoleViews(engine, el.id, prepared)
  const media = node.inputs.filter((p) => p.type !== 'text')
  const texts = node.inputs.filter((p) => p.type === 'text').flatMap((p) => ups.get(p.id) ?? [])
  const locate = (u: Upstream) => {
    engine.selection.set([u.source.id])
    engine.zoomToFit([u.source.id])
  }
  const disconnect = (u: Upstream) => removeEdges(engine.doc, [u.edgeId])
  const removePreset = (assetId: string) => {
    const latest = engine.doc.get(el.id)
    if (engine.doc.readOnly || !latest) return
    engine.doc.undo.stopCapturing()
    setParams(engine.doc, el.id, removePresetImage(latest.params ?? {}, assetId))
    engine.doc.undo.stopCapturing()
  }

  /** 上传文件到节点左侧，连到指定输入端口，然后选回节点 */
  const upload = async (files: File[]) => {
    const port = target?.port
    const rect = engine.scene.rect(el.id)
    if (!port || !rect || !files.length) return
    const expected = target?.edgeId ? engine.doc.getEdge(target.edgeId) : undefined
    const selectedFiles = port.multiple && !target?.edgeId ? files : files.slice(0, 1)
    const batch = beginImport(engine, selectedFiles.length)
    const notes: string[] = []
    try {
      const res = await importFiles(
        engine,
        selectedFiles,
        { x: rect.x - UPLOAD_OFFSET, y: rect.y + rect.h / 2 },
        batch.progress,
        { signal: batch.signal, select: false, keepCapturing: true },
      )
      if (useCanvas.getState().engine !== engine || !engine.doc.has(el.id)) return
      if (!port.multiple && !target?.edgeId && inputEdges(engine.doc, el.id, port.id).length) {
        notes.push('这个输入已接入其他参考，上传的素材保留在画布上，没有覆盖新参考')
        return
      }
      if (target?.edgeId) {
        const current = engine.doc.getEdge(target.edgeId)
        if (
          !expected ||
          !current ||
          current.from[0] !== expected.from[0] ||
          current.from[1] !== expected.from[1]
        ) {
          notes.push('参考槽位已变化，上传的素材保留在画布上，没有覆盖新参考')
          return
        }
      }
      for (const id of res.created) {
        const src = engine.doc.get(id)
        const out = src && (src.kind === 'image' || src.kind === 'video' || src.kind === 'audio')
        if (out) {
          if (target?.edgeId) {
            if (replaceInput(engine.doc, target.edgeId, [id, src.kind]) && expected)
              replaceReferenceName(
                engine.doc,
                el.id,
                expected.from[0],
                {
                  type: src.kind as 'image' | 'video' | 'audio',
                  source: id,
                  sourcePort: src.kind,
                  assetId: src.assetId ?? '',
                },
                expected.from[1],
              )
          } else connect(engine.doc, [id, src.kind], [el.id, port.id])
        }
      }
      // 每个失败文件给出具体原因（网络断开、格式不支持、服务端报错各说各的）。
      if (res.skipped.length) {
        const shown = res.skipped.slice(0, 3).map((s) => `${s.name}（${s.reason}）`)
        notes.push(
          `${res.skipped.length} 个参考素材未上传：${shown.join('，')}${res.skipped.length > 3 ? ' 等' : ''}`,
        )
      }
    } catch (error) {
      // 画布切换等主动中止和网络失败分开说，不能把中止当成「素材已就绪」。
      notes.push(
        batch.signal.aborted
          ? '参考上传已停止'
          : error instanceof Error
            ? error.message
            : '素材导入失败',
      )
    } finally {
      // 导入内部在网络返回后开步；这里收口，让落元素、接线/替换共用一步撤销。
      engine.doc.undo.stopCapturing()
      batch.finish(notes)
    }
  }
  const pick = (port: InputPort, edgeId?: string) => {
    setTarget({ port, edgeId })
    requestAnimationFrame(() => fileRef.current?.click())
  }
  /** 放到 over 现在的位置：往后拖落在它后面，往前拖落在它前面，和拖动时的让位一致 */
  const move = (port: InputPort, id: string, over: string) => {
    const ids = inputEdges(engine.doc, el.id, port.id).map((e) => e.id)
    const to = ids.indexOf(over)
    if (!ids.includes(id) || to < 0 || id === over) return
    ids.splice(ids.indexOf(id), 1)
    ids.splice(to, 0, id)
    engine.doc.undo.stopCapturing()
    reorderInputs(engine.doc, [el.id, port.id], ids)
    engine.doc.undo.stopCapturing()
  }
  const portOf = (edgeId: string) =>
    media.find((p) => (ups.get(p.id) ?? []).some((u) => u.edgeId === edgeId))
  // 只能在同一个输入里换序：别的输入的瓦片不让位，免得看着能放、松手又弹回去
  const collision: CollisionDetection = (args) => {
    const port = portOf(String(args.active.id))
    return rectIntersection({
      ...args,
      droppableContainers: args.droppableContainers.filter(
        (item) => port && portOf(String(item.id)) === port,
      ),
    })
  }
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return
    const activeId = String(active.id)
    const port = portOf(activeId)
    if (port) move(port, activeId, String(over.id))
  }
  const previewUpstream = (up: Upstream) => {
    const v = up.value
    if (v && (v.type === 'image' || v.type === 'video' || v.type === 'audio'))
      useCanvas
        .getState()
        .view({ assetId: v.assetId, kind: v.type, name: up.source.name ?? '参考素材' })
    else locate(up)
  }
  const previewAsset = (
    assetId: string,
    name: string,
    kind: 'image' | 'video' | 'audio' = 'image',
  ) => useCanvas.getState().view({ assetId, kind, name })
  const locateElement = (id: string) => {
    if (!engine.doc.has(id)) return
    engine.selection.set([id])
    engine.zoomToFit([id])
  }

  /** 把这条参考插进提示词末尾，并建立名称绑定，正文里就能 @ 它。 */
  const insertReference = (identity: ReferenceIdentity) => {
    const current = engine.doc.get(el.id)
    if (!current) return
    const name = referenceName(engine.doc, identity)
    const prompt = String(current.params?.prompt ?? '')
    engine.doc.undo.stopCapturing()
    bindReferenceName(engine.doc, el.id, identity)
    setParam(
      engine.doc,
      el.id,
      'prompt',
      `${prompt}${prompt && !/\s$/.test(prompt) ? ' ' : ''}@${name} `,
    )
    engine.doc.undo.stopCapturing()
  }
  // 生成视频的图片按模式标注用途：图生视频第 1 张是首帧，首尾帧第 1、2 张分别是首帧、尾帧
  const mode = node.capability === 'video.generate' ? el.params?.mode : undefined
  /** 非参考模式的视频里，图片按位置表示首帧 / 尾帧；这些位置没有平台编号。 */
  const frameRole = (position: number): InputSentReference['role'] => {
    if (!mode) return undefined
    if (mode === 'image') return position === 1 ? 'firstFrame' : undefined
    if (mode === 'lastFrame') return position === 1 ? 'lastFrame' : undefined
    if (mode === 'frames')
      return position === 1 ? 'firstFrame' : position === 2 ? 'lastFrame' : undefined
    return undefined
  }
  // ── 顶部参考素材：只认服务端给的送入清单，编号与最终提示词一致 ──
  const upsList = media.flatMap((port) => (ups.get(port.id) ?? []).map((u) => ({ port, u })))
  const moveUpstream = (port: InputPort, edgeId: string, delta: number) => {
    const ids = (ups.get(port.id) ?? []).map((up) => up.edgeId)
    const i = ids.indexOf(edgeId)
    const j = i + delta
    if (i < 0 || j < 0 || j >= ids.length) return
    const ordered = [...ids]
    ;[ordered[i], ordered[j]] = [ordered[j]!, ordered[i]!]
    engine.doc.undo.stopCapturing()
    reorderInputs(engine.doc, [el.id, port.id], ordered)
    engine.doc.undo.stopCapturing()
  }
  /** 服务端还没给清单时（例如旧记录），退回按连线顺序显示。 */
  const fallbackSent = (): LinkedReference[] => {
    const submitted = prepared && !preparing ? submittedMedia(prepared) : []
    const ordinals = { image: 0, video: 0, audio: 0 }
    let index = 0
    return upsList.flatMap(({ port, u }) => {
      const v = u.value
      if (!v || !('assetId' in v)) return []
      const position = ++ordinals[v.type]
      const match = submitted.findIndex(
        (item) =>
          item.port === port.id &&
          item.type === v.type &&
          item.assetId === v.assetId &&
          (!item.source || item.source === u.source.id) &&
          (!item.sourcePort || item.sourcePort === u.sourcePort),
      )
      // 旧记录没有来源身份时按连线顺序逐条消耗，不重复使用同素材的第一个编号。
      const number = match < 0 ? position : submitted.splice(match, 1)[0]!.index
      const role = v.type === 'image' ? frameRole(number) : undefined
      return [
        {
          index: ++index,
          token: mediaToken(node, el.params, v.type, number),
          ...(role ? { role } : {}),
          assetId: v.assetId,
          kind: v.type,
          elementId: u.source.id,
          name: u.source.name ?? '参考素材',
          origins: ['edge' as const],
          link: { port, u },
        },
      ]
    })
  }
  /**
   * 服务端 sent 只包含图片。参考视频 / 音频同样必须出现在唯一的顶部列表里，
   * 按媒体类型各自编号（与最终提示词一致），并从实际输入补进来。
   */
  const extraMedia = (images: InputSentReference[]): LinkedReference[] => {
    if (!prepared) return []
    let offset = images.length
    return submittedMedia(prepared).flatMap((item) => {
      if (item.type === 'image' || !item.assetId) return []
      const found = referenceLink(upsList, item)
      const source = item.source ?? found?.u.source.id
      const mentioned = (prepared.refs ?? []).filter(
        (ref) =>
          ref.media === item.type &&
          ref.sent.includes(item.assetId!) &&
          (!source || ref.elementId === source),
      )
      const origins = new Set<InputReferenceOrigin>()
      if (found) origins.add('edge')
      if (mentioned.length) origins.add('mention')
      if (mentioned.some((ref) => ref.kind === 'character')) origins.add('role')
      // 旧执行记录没有 refs 时保留原来的连线来源展示。
      if (!origins.size) origins.add('edge')
      const elementId = source ?? mentioned[0]?.elementId
      const name =
        found?.u.source.name ??
        mentioned[0]?.name ??
        (item.source && engine.doc.get(item.source)?.name) ??
        '参考素材'
      offset++
      return [
        {
          index: offset,
          token: mediaToken(node, el.params, item.type, item.index),
          assetId: item.assetId,
          kind: item.type,
          link: found,
          ...(elementId ? { elementId } : {}),
          name,
          origins: [...origins],
        },
      ]
    })
  }
  // 服务端只对实际解析到的 @ 元素应用 requiredRefs。单有连线或残留绑定都不算。
  const requirable = new Set(
    !preparing && node.paramsSchema && fieldsOf(node).some(([key]) => key === 'requiredRefs')
      ? (prepared?.refs ?? []).map((ref) => ref.elementId).filter((id) => engine.doc.has(id))
      : [],
  )
  const requiredRefs = Array.isArray(el.params?.requiredRefs)
    ? (el.params.requiredRefs as string[]).filter((id) => engine.doc.has(id))
    : []
  const toggleRequired = (id: string) =>
    setParam(
      engine.doc,
      el.id,
      'requiredRefs',
      requiredRefs.includes(id) ? requiredRefs.filter((x) => x !== id) : [...requiredRefs, id],
    )
  const sentItems: LinkedReference[] =
    prepared?.status === 'unprepared'
      ? []
      : Array.isArray(prepared?.sent)
        ? [
            ...prepared.sent.map((item) => ({
              ...item,
              link: item.origins.includes('edge')
                ? referenceLink(upsList, {
                    source: item.elementId,
                    type: item.kind ?? 'image',
                    assetId: item.assetId,
                  })
                : undefined,
            })),
            ...extraMedia(prepared.sent),
          ]
        : fallbackSent()
  const unsentItems = unsentReferences(prepared, upsList, sentItems)
  const idlePresetImages = unsentItems.filter(
    (item) => item.origins.includes('preset') && item.reason === 'unsupported',
  ).length
  const limit = prepared?.referenceLimit
  // 图片 / 视频 / 音频分开计数，各自对比模型上限；没声明上限的类型只写数量
  const counts = countByKind(sentItems)
  const catalog = useCatalog((s) => s.catalog)
  // 没有参数表的节点选不了模型，也就没有上限可对照
  const modelLimits = node.paramsSchema
    ? selectedModel(catalog, node, el.params)?.info.limits
    : undefined
  const kindLimits = {
    image: limit ?? modelLimits?.references?.max,
    video: modelLimits?.referenceMedia?.video,
    audio: modelLimits?.referenceMedia?.audio,
  }
  // 文生视频模式不送入任何连入的素材：连了却不送要明说，并给出当前模型能用的模式
  const connected = {
    images: ups.get('images')?.length ?? 0,
    videos: ups.get('videos')?.length ?? 0,
    audios: ups.get('audios')?.length ?? 0,
  }
  const modeSwitch =
    node.capability === 'video.generate' && (mode ?? node.defaults?.mode ?? 'text') === 'text'
      ? (
          [
            { mode: 'image', label: '切换为图生视频', usable: connected.images >= 1 },
            {
              mode: 'reference',
              label: '切换为参考模式',
              usable:
                connected.images + connected.videos + connected.audios + idlePresetImages >= 1,
            },
          ] as const
        ).filter(
          (option) =>
            option.usable &&
            (modelLimits?.videoModes === undefined || modelLimits.videoModes.includes(option.mode)),
        )
      : []
  const idleConnected = connected.images + connected.videos + connected.audios + idlePresetImages
  const countsText = (['image', 'video', 'audio'] as const)
    .filter((kind) => counts[kind] > 0 || kindLimits[kind] !== undefined)
    .map((kind) =>
      kindLimits[kind] === undefined
        ? `${MEDIA_KIND_LABELS[kind]} ${counts[kind]}`
        : `${MEDIA_KIND_LABELS[kind]} ${counts[kind]}/${kindLimits[kind]}`,
    )
    .join(' · ')

  /**
   * 瓦片说明优先用正文里指向这张图的引用原文（去掉开头的 @），用户在正文看到「@叶舒」，
   * 瓦片下就是同样的「叶舒」。引用的编号是同类媒体内的序号，所以视频 / 音频按同类顺序号去查。
   */
  const mentionNames = new Map<string, string>()
  for (const ref of prepared?.promptReferences ?? []) {
    if (ref.reason) continue
    const text = ref.text.replace(/^@/, '')
    if (!text) continue
    for (const index of ref.indices) {
      const key = `${ref.kind ?? 'image'}:${index}`
      if (!mentionNames.has(key)) mentionNames.set(key, text)
    }
  }
  const kindSeen = { image: 0, video: 0, audio: 0 }
  const captions = sentItems.map((item) => {
    const kind = item.kind ?? 'image'
    const ordinal = kind === 'image' ? item.index : ++kindSeen[kind]
    const source = item.elementId ? engine.doc.get(item.elementId) : undefined
    return (
      mentionNames.get(`${kind}:${ordinal}`) ??
      (source?.kind === 'node' ? outlineFullTitle(engine.doc, source, catalog) : item.name)
    )
  })
  /** 相邻、同一来源且说明相同的瓦片算一组：组长写一次名字，宽度横跨整组。 */
  const groupSizes = sentItems.map((item, i) => {
    const prev = sentItems[i - 1]
    if (
      i > 0 &&
      item.elementId &&
      prev?.elementId === item.elementId &&
      captions[i - 1] === captions[i]
    )
      return 0
    let size = 1
    while (
      sentItems[i + size]?.elementId === item.elementId &&
      captions[i + size] === captions[i] &&
      item.elementId
    )
      size++
    return size
  })
  /** 瓦片名字后的「送入数/可选数」：只在没带全或手动选过时显示 */
  const roleTile = (role: (typeof roles)[number]) => ({
    name: role.name,
    count:
      role.available.length > role.sent.length || role.picks !== undefined
        ? `${role.sent.length}/${role.available.length}`
        : undefined,
  })
  const tiles: React.ReactNode[] = []
  const sortableIds: string[] = []
  for (const [position, item] of sentItems.entries()) {
    const port = item.link?.port
    const up = item.link?.u
    if (up && port) sortableIds.push(up.edgeId)
    // 角色的图：名字变成打开这个角色选择器的入口。靠送入的 assetId 找角色，不看连线来源
    const role =
      item.origins.includes('role') && (item.kind ?? 'image') === 'image'
        ? roles.find((r) => r.sent.includes(item.assetId))
        : undefined
    tiles.push(
      <ReferenceTile
        key={`${item.assetId}:${item.index}`}
        item={item}
        caption={captions[position]!}
        group={groupSizes[position]!}
        up={up}
        index={item.index}
        draggable={!!port?.multiple}
        onLocate={
          up ? () => locate(up) : item.elementId ? () => locateElement(item.elementId!) : undefined
        }
        onPreview={() =>
          up ? previewUpstream(up) : previewAsset(item.assetId, item.name, item.kind)
        }
        onRemove={
          up
            ? () => disconnect(up)
            : item.origins.includes('preset')
              ? () => removePreset(item.assetId)
              : undefined
        }
        onReplace={up && port ? () => setReplacing({ port, edgeId: up.edgeId }) : undefined}
        onUpload={up && port ? () => pick(port, up.edgeId) : undefined}
        onMove={up && port ? (delta) => moveUpstream(port, up.edgeId, delta) : undefined}
        required={!!item.elementId && requiredRefs.includes(item.elementId)}
        onToggleRequired={
          item.elementId && requirable.has(item.elementId)
            ? () => toggleRequired(item.elementId!)
            : undefined
        }
        canPrevious={!!up && !!port && (ups.get(port.id) ?? [])[0]?.edgeId !== up.edgeId}
        canNext={!!up && !!port && (ups.get(port.id) ?? []).at(-1)?.edgeId !== up.edgeId}
        onReference={
          up && identityOf(up) && mode === 'reference' && !preparing
            ? () => insertReference(identityOf(up)!)
            : undefined
        }
        role={role ? roleTile(role) : undefined}
        onPickRole={
          role ? (anchor) => setRolePicker({ anchor, elementId: role.elementId }) : undefined
        }
      />,
    )
  }

  // 有图可选但一张都没送的角色（仅文字，或被舍弃）；节点不收参考图、角色没图时没有可选的，不列
  const sentRoleIds = new Set(
    tiles.length ? roles.filter((r) => r.sent.length).map((r) => r.elementId) : [],
  )
  const textOnlyRoles = roles.filter(
    (r) =>
      r.available.length > 0 &&
      r.sent.length === 0 &&
      !sentRoleIds.has(r.elementId) &&
      !(prepared?.refs ?? []).some(
        (ref) => ref.elementId === r.elementId && ref.reason === 'unsupported',
      ),
  )
  const candidates = canvasAnchor
    ? filterReferenceCandidates(referenceCandidates(engine, el, media, catalog), canvasQuery)
    : []
  const cycles = upsList.filter(({ u }) => u.cycle)
  const hasTiles = tiles.length > 0
  const hasAdds = media.some((port) => port.multiple || !(ups.get(port.id) ?? []).length)
  // 没有媒体端口 / 连线的节点也要显示服务端报告的未送入项（例如 @ 的参考图不被支持）。
  if (!hasTiles && !hasAdds && !texts.length && !unsentItems.length && !cycles.length && !toolbar)
    return null
  return (
    // 拖拽换序的上下文：主行与未送入折叠区共用，放下才写文档，Esc 取消不写
    <DndContext sensors={sensors} collisionDetection={collision} onDragEnd={onDragEnd}>
      <div className="plein-generator-inputs flex flex-col gap-1 px-4 pt-2">
        <div className="plein-generator-input-tools flex empty:hidden flex-wrap items-center gap-related">
          {hasAdds && (
            <>
              <Button
                variant="secondary"
                size="sm"
                aria-label="上传参考"
                aria-expanded={!!addAnchor}
                onClick={(e) => {
                  setCanvasAnchor(null)
                  setAddAnchor(addAnchor ? null : e.currentTarget)
                }}
              >
                <Icon name="plus" size={14} />
                上传
              </Button>
              <AnimatePresence>
                {addAnchor && (
                  <Popover
                    anchor={addAnchor}
                    onClose={() => setAddAnchor(null)}
                    label="上传参考"
                    width={220}
                  >
                    <div className="flex flex-col items-stretch gap-1">
                      {media.map((port) => (
                        <Button
                          key={`add-${port.id}`}
                          onClick={() => {
                            setAddAnchor(null)
                            pick(port)
                          }}
                          title={`上传${port.label}，也可以从画布上的对应素材拖线连入`}
                          size="sm"
                          variant="secondary"
                          className={
                            port.required && !(ups.get(port.id) ?? []).length ? 'text-danger' : ''
                          }
                        >
                          <Icon name="plus" size={14} />
                          {port.label}
                        </Button>
                      ))}
                    </div>
                  </Popover>
                )}
              </AnimatePresence>
              <Button
                variant="secondary"
                size="sm"
                aria-label="画布参考"
                aria-expanded={!!canvasAnchor}
                onClick={(e) => {
                  setAddAnchor(null)
                  setCanvasQuery('')
                  setCanvasAnchor(canvasAnchor ? null : e.currentTarget)
                }}
              >
                <Icon name="board" size={14} />
                画布参考
              </Button>
              <AnimatePresence>
                {canvasAnchor && (
                  <Popover
                    anchor={canvasAnchor}
                    onClose={() => setCanvasAnchor(null)}
                    label="画布参考"
                    width={340}
                  >
                    <Input
                      className="mb-2 w-full"
                      aria-label="搜索画布参考"
                      placeholder="搜索画布素材"
                      value={canvasQuery}
                      onChange={(e) => setCanvasQuery(e.target.value)}
                    />
                    <div
                      role="listbox"
                      aria-label="可用画布素材"
                      className="ui-scrollbar max-h-64 overflow-y-auto"
                    >
                      {candidates.map((c) => (
                        <Button
                          key={`${c.sourceId}/${c.outputId}/${c.portId}`}
                          role="option"
                          aria-selected={false}
                          variant="menu"
                          className="w-full"
                          onClick={() => {
                            if (
                              !media.find((p) => p.id === c.portId)?.multiple &&
                              inputEdges(engine.doc, el.id, c.portId).length
                            ) {
                              useCanvas.getState().notify('该输入已接入参考，请重新选择')
                              return
                            }
                            engine.doc.undo.stopCapturing()
                            const edge = connect(
                              engine.doc,
                              [c.sourceId, c.outputId],
                              [el.id, c.portId],
                            )
                            engine.doc.undo.stopCapturing()
                            if (edge) setCanvasAnchor(null)
                            else useCanvas.getState().notify('无法添加该参考，请重新选择')
                          }}
                        >
                          <span className="flex size-6 flex-none items-center justify-center overflow-hidden rounded-xs bg-surface-3">
                            {c.media ? (
                              <img
                                src={assetUrls.variant(
                                  c.media.assetId,
                                  c.media.kind === 'video' ? 'poster' : 'thumb-256',
                                )}
                                alt=""
                                loading="lazy"
                                className="size-full object-cover"
                              />
                            ) : (
                              <Icon
                                name={
                                  c.outputType === 'video'
                                    ? 'video'
                                    : c.outputType === 'audio'
                                      ? 'audio'
                                      : 'image'
                                }
                                size={14}
                              />
                            )}
                          </span>
                          <span className="min-w-0 flex-1 text-left">
                            <span className="block truncate">{c.sourceName}</span>
                            <span className="ui-menu-desc">
                              {c.portLabel}
                              {!c.media && c.outputType !== 'audio' && ' · 还没有结果'}
                            </span>
                          </span>
                        </Button>
                      ))}
                      {!candidates.length && (
                        <p className="px-2 py-3 text-xs text-ink-subtle">没有匹配的可用素材</p>
                      )}
                    </div>
                  </Popover>
                )}
              </AnimatePresence>
            </>
          )}
          <RoleReferencePicker engine={engine} nodeId={el.id} data={prepared} />
          <AnimatePresence>
            {rolePicker && (
              <RoleReferencePopover
                engine={engine}
                nodeId={el.id}
                data={prepared}
                anchor={referenceRow.current ?? rolePicker.anchor}
                elementId={rolePicker.elementId}
                onClose={() => setRolePicker(null)}
              />
            )}
          </AnimatePresence>
          {toolbar}
          {/* 只有文本口的节点（分镜）不写「送入 0 项」 */}
          {(media.length > 0 || hasTiles || preparing) && (
            <div className="ml-auto flex min-w-0 items-baseline gap-related text-xs text-ink-subtle">
              {/* 确认状态和计数放同一行：单独占一行会把下面的参考图挤下去再弹回，挂在瓦片上的选图弹层也跟着跳 */}
              {preparing && (
                <span role="status" className="truncate">
                  {preparationError ? '输入确认失败，请在实际输入处重试' : '正在确认参考素材…'}
                </span>
              )}
              <span className="flex-none max-sm:hidden">参考素材</span>
              <span className="flex-none">
                送入 {sentItems.length} 项{countsText ? `（${countsText}）` : ''}
              </span>
            </div>
          )}
        </div>
        {cycles.map(({ u }) => (
          <div
            key={u.edgeId}
            role="status"
            className="flex items-center gap-2 text-xs text-warning"
          >
            <span className="min-w-0 break-words">「{u.source.name ?? '参考图'}」存在循环引用</span>
            <Button variant="quiet" size="xs" onClick={() => locate(u)}>
              定位来源
            </Button>
            <Button variant="quiet" size="xs" onClick={() => disconnect(u)}>
              断开连线
            </Button>
          </div>
        ))}
        {node.capability === 'video.generate' &&
          (mode ?? node.defaults?.mode ?? 'text') === 'text' &&
          idleConnected > 0 && (
            <div
              role="status"
              data-testid="mode-mismatch"
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-warning"
            >
              <Icon name="warning" size={14} />
              <span className="min-w-0">
                已连入 {idleConnected} 项参考素材，但「{VIDEO_MODE_LABELS.text}」模式不会送入模型
              </span>
              {modeSwitch.map((option) => (
                <Button
                  key={option.mode}
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    engine.doc.undo.stopCapturing()
                    setParam(engine.doc, el.id, 'mode', option.mode)
                    engine.doc.undo.stopCapturing()
                  }}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          )}
        <section
          className="plein-generator-references flex min-w-0 flex-col gap-1"
          aria-label="参考素材"
        >
          {/* 主行可排序的 edgeId：按送入顺序排列 */}
          <SortableContext items={sortableIds} strategy={horizontalListSortingStrategy}>
            <div
              ref={referenceRow}
              data-testid="submitted-references"
              aria-label="实际送入的参考素材"
              aria-busy={preparing}
              className="ui-scrollbar flex items-start gap-related overflow-x-auto py-tight empty:hidden"
            >
              {tiles}
              {/* 被 @ 了却一张图都没送：没有瓦片可点，留一个占位入口去选图 */}
              {textOnlyRoles.map((role) => (
                <button
                  key={role.elementId}
                  type="button"
                  aria-label={`${role.name} · ${role.picks ? '仅文字' : '未送图'}，选择参考图`}
                  title={`选择「${role.name}」要带的参考图`}
                  onClick={(e) =>
                    setRolePicker({ anchor: e.currentTarget, elementId: role.elementId })
                  }
                  className="flex h-12 max-w-40 flex-none items-center rounded-md border border-dashed border-line px-2 text-xs text-ink-subtle hover:border-accent hover:text-accent"
                >
                  <span className="truncate">
                    {role.name} · {role.picks ? '仅文字' : '未送图'}
                  </span>
                </button>
              ))}
            </div>
          </SortableContext>
        </section>
        {unsentItems.length > 0 && (
          <details className="plein-generator-unsent text-2xs text-ink-subtle">
            <summary className="cursor-pointer py-1">未送入 · {unsentItems.length}</summary>
            <ul className="flex flex-col gap-1 pb-1">
              {unsentItems.map((item) => {
                const preset = item.origins.includes('preset')
                const up = item.link?.u
                const port = item.link?.port
                const order = port ? (ups.get(port.id) ?? []).map((x) => x.edgeId) : []
                const at = up ? order.indexOf(up.edgeId) : -1
                return (
                  <li
                    key={
                      up?.edgeId ??
                      `${item.reason}:${item.elementId ?? ''}:${item.assetId ?? ''}:${item.name}`
                    }
                  >
                    <span className="text-ink-muted">{item.name}</span>
                    <span className="mx-1">·</span>
                    <span>{item.message}</span>
                    {preset && item.assetId && (
                      <>
                        <Button
                          variant="quiet"
                          size="xs"
                          onClick={() => previewAsset(item.assetId!, item.name, 'image')}
                        >
                          预览
                        </Button>
                        <Button
                          variant="quiet"
                          size="xs"
                          aria-label={'移除未送入预设参考图「' + item.name + '」'}
                          onClick={() => removePreset(item.assetId!)}
                        >
                          从当前节点移除
                        </Button>
                      </>
                    )}
                    {item.elementId && engine.doc.has(item.elementId) && (
                      <Button
                        variant="quiet"
                        size="xs"
                        className="ml-1"
                        onClick={() => locateElement(item.elementId!)}
                      >
                        定位到画布
                      </Button>
                    )}
                    {/* 连线来源的未送入项保留原有管理入口：预览、替换、排序、断开。 */}
                    {up && port && (
                      <>
                        {up.value && 'assetId' in up.value && (
                          <Button
                            variant="quiet"
                            size="xs"
                            className="ml-1"
                            aria-label={`预览未送入参考「${item.name}」`}
                            title={`预览「${item.name}」`}
                            onClick={() => previewUpstream(up)}
                          >
                            <Icon name={up.value.type} size={12} />
                            预览
                          </Button>
                        )}
                        <Button
                          variant="quiet"
                          size="xs"
                          className="ml-1"
                          aria-label={`替换未送入参考「${item.name}」`}
                          title="从画布替换这条连线"
                          onClick={() => setReplacing({ port, edgeId: up.edgeId })}
                        >
                          <Icon name="retry" size={12} />
                          替换
                        </Button>
                        <Button
                          variant="quiet"
                          size="xs"
                          className="ml-1"
                          aria-label={`上传替换未送入参考「${item.name}」`}
                          title="上传新素材替换这条连线"
                          onClick={() => pick(port, up.edgeId)}
                        >
                          <Icon name="upload" size={12} />
                          上传替换
                        </Button>
                        {port.multiple && order.length > 1 && (
                          <>
                            <Button
                              variant="quiet"
                              size="xs"
                              aria-label={`向前移动未送入参考「${item.name}」`}
                              disabled={at <= 0}
                              onClick={() => moveUpstream(port, up.edgeId, -1)}
                            >
                              <Icon name="chevronLeft" size={12} />
                            </Button>
                            <Button
                              variant="quiet"
                              size="xs"
                              aria-label={`向后移动未送入参考「${item.name}」`}
                              disabled={at < 0 || at >= order.length - 1}
                              onClick={() => moveUpstream(port, up.edgeId, 1)}
                            >
                              <Icon name="chevronRight" size={12} />
                            </Button>
                          </>
                        )}
                        <Button
                          variant="quiet"
                          size="xs"
                          className="ml-1 text-danger"
                          aria-label={`断开未送入参考「${item.name}」`}
                          onClick={() => disconnect(up)}
                        >
                          <Icon name="x" size={12} />
                          断开
                        </Button>
                      </>
                    )}
                    {item.elementId && requirable.has(item.elementId) && (
                      <Button
                        variant="quiet"
                        size="xs"
                        className="ml-1"
                        aria-pressed={requiredRefs.includes(item.elementId)}
                        title={
                          requiredRefs.includes(item.elementId)
                            ? '必需参考：缺图或放不下时不提交。点击改为可选'
                            : '设为必需参考：优先送入，缺图或放不下时不提交'
                        }
                        onClick={() => toggleRequired(item.elementId!)}
                      >
                        <Icon name="star" size={12} />
                        {requiredRefs.includes(item.elementId) ? '必需' : '可选'}
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
          </details>
        )}
        {replacing && (
          <div className="flex items-center gap-2 rounded-lg bg-surface-2 p-2">
            <Select
              aria-label="替换参考素材"
              className="ui-input min-w-0 flex-1"
              value=""
              options={[
                { value: '', label: '从当前画布选择素材…', disabled: true },
                ...[...engine.doc.elements()].flatMap((source) =>
                  source.id === el.id
                    ? []
                    : (elementPorts(source)?.outputs ?? [])
                        .filter((p) => p.type === replacing.port.type || p.type === 'any')
                        .map((p) => ({
                          value: JSON.stringify([source.id, p.id]),
                          label: `${source.name ?? source.id} · ${p.label}`,
                        })),
                ),
              ]}
              onChange={(selected) => {
                const [id, portId] = JSON.parse(selected) as [string, string]
                const previous = engine.doc.getEdge(replacing.edgeId)
                engine.doc.undo.stopCapturing()
                const ok = replaceInput(engine.doc, replacing.edgeId, [id, portId])
                const value = upstreams(engine, el.id, null)
                  .get(replacing.port.id)
                  ?.find((up) => up.edgeId === replacing.edgeId)?.value
                if (ok && previous) {
                  // 新来源可能还没有结果：仍要更新绑定与正文，等它生成后用它的结果，
                  // 不能边指向新素材、正文还留着旧引用。类型先按输入口/来源元素推断。
                  const source = engine.doc.get(id)
                  const kind =
                    value?.type && value.type !== 'text' && value.type !== 'json'
                      ? value.type
                      : replacing.port.type === 'image' ||
                          replacing.port.type === 'video' ||
                          replacing.port.type === 'audio'
                        ? replacing.port.type
                        : source?.kind === 'image' ||
                            source?.kind === 'video' ||
                            source?.kind === 'audio'
                          ? source.kind
                          : 'image'
                  replaceReferenceName(
                    engine.doc,
                    el.id,
                    previous.from[0],
                    {
                      type: kind,
                      source: id,
                      sourcePort: portId,
                      assetId: value && 'assetId' in value ? value.assetId : '',
                    },
                    previous.from[1],
                  )
                }
                engine.doc.undo.stopCapturing()
                if (!ok) useCanvas.getState().notify('无法替换：素材重复或类型不匹配')
                setReplacing(null)
              }}
            />
            <Button variant="quiet" onClick={() => setReplacing(null)}>
              取消
            </Button>
          </div>
        )}
        {texts.length > 0 && (
          <div className="flex flex-wrap items-center gap-tight text-xs text-ink-subtle">
            上游文本
            {texts.map((u) => (
              <TextChip
                key={u.edgeId}
                up={u}
                onLocate={() => locate(u)}
                onRemove={() => disconnect(u)}
              />
            ))}
          </div>
        )}
        <input
          ref={fileRef}
          type="file"
          hidden
          multiple={target?.port.multiple && !target.edgeId}
          accept={target ? `${target.port.type}/*` : undefined}
          onChange={(e) => {
            const files = [...(e.target.files ?? [])]
            e.target.value = ''
            void upload(files)
          }}
        />
      </div>
    </DndContext>
  )
}

/** 上游素材的身份，用于在提示词末尾插入 @ 名称。 */
function identityOf(up: Upstream): ReferenceIdentity | undefined {
  const value = up.value
  if (!value || value.type === 'text' || value.type === 'json') return undefined
  return {
    type: value.type,
    assetId: value.assetId,
    source: up.source.id,
    sourcePort: up.sourcePort,
  }
}
