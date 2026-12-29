import {
  addSubjectImage,
  REFERENCE_IMAGES,
  rememberAcceptedPlan,
  resolveShotAsset,
  shotAssetBinding,
  subjectImageNode,
  subjectImagePrompt,
  writeStoryboardShots,
} from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import {
  adoptResultManually,
  type CanvasElement,
  currentResult,
  deleteElements,
  elementPorts,
  findFreeSpot,
  type PleinDoc,
  setParams,
  updateElement,
} from '@plein/doc'
import {
  type CreativeDesign,
  type CameraParts,
  designOf,
  designShot,
  designSubset,
  mergeDesign,
  type Shot,
  type ShotAssetBinding,
  STORYBOARD_TYPE,
  presetImagesOf,
  samePresetImages,
  PlanImages,
} from '@plein/nodes'
import type { Catalog, LibraryItem, StoryboardBatchPlan, StoryboardBatchRow } from '@plein/protocol'
import { api } from '../../api/client'
import { isSyncPending, syncPendingRetryDelay } from '../../api/syncPending'
import { applyCast, castLibrary } from '../../canvas/cast'
import { adaptToModel, selectedModel } from '../../canvas/modelParams'
import { findNode, nodeElement, nodeFactory, placeElement } from '../../canvas/nodes'
import { undoNotice } from '../../canvas/undoNotice'
import { saveElementName } from '../../canvas/rename'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { choiceDialog, confirmDialog } from '../../ui/Dialog'
import { coverOf, placeInputOf, placeLibraryItem } from '../library/canvas'
import { useLibrary } from '../library/store'
import { connectedBoard } from '../script/storyboard'
import { nodeRunRequest } from '../runs/nodeRunRequest'
import {
  expandedNodes,
  expandShots,
  shotsOf,
  type ShotSource,
  syncExpanded,
} from '../storyboard/model'
import {
  knownSubjects,
  loadLibrary,
  nameAfterStory,
  ownMatch,
  rememberFilm,
  savedInStory,
} from './known'
import { type CastSubjectKind, firstMention, type StudioSubject, SUBJECT_KINDS } from './model'
import { optionRecord } from '../generator/modelOptions'
import { inheritedSettings, pickSettings, QUALITY, refitSize, tierOf } from './settings'
import { type Stage, useStudio } from './store'
import type { BundleApplication } from '../presets/BundlePicker'

/** 工作室里的动作：用户只说「生成这一镜」，展开、同步、预检和提交都在这里完成。 */

const notify = (message: string) => useCanvas.getState().notify(message)
const FRAME_GAP = 60
const COLUMNS = 6

/** 刚改完就生成时本机改动可能还在路上：等它追平，不让用户重试。 */
async function whenSynced<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (!isSyncPending(error) || attempt >= 12) throw error
      await new Promise((resolve) => setTimeout(resolve, syncPendingRetryDelay(attempt)))
    }
  }
}

function context(engine: Engine) {
  const state = useCanvas.getState()
  if (state.engine !== engine || !state.canvasId) return null
  if (engine.doc.readOnly) {
    notify('当前画布为只读，无法生成')
    return null
  }
  return { canvasId: state.canvasId, catalog: useCatalog.getState().catalog }
}

/**
 * 保证整份分镜都有生成节点。整份一起展开，成片里的顺序才和镜头顺序一致；
 * 新建的镜头框排成网格，不在画布上拉成一长列。
 */
export function ensureExpanded(engine: Engine, boardId: string) {
  const { doc } = engine
  const done = expandedNodes(engine, boardId)
  const missing = shotsOf(doc.get(boardId))
    .map((shot) => shot.id)
    .filter((id) => !done.has(id))
  if (!missing.length) return
  doc.undo.stopCapturing()
  const { frames } = expandShots(engine, boardId, missing, useCatalog.getState().catalog)
  inheritSettings(engine, boardId, new Set(missing))
  const rects = frames.flatMap((id) => {
    const el = doc.get(id)
    return el ? [el] : []
  })
  const origin = rects[0]
  if (origin) {
    const stepX = Math.max(...rects.map((el) => el.w)) + FRAME_GAP
    const stepY = Math.max(...rects.map((el) => el.h)) + FRAME_GAP
    doc.ydoc.transact(() => {
      rects.forEach((el, i) =>
        updateElement(doc, el.id, {
          x: origin.x + (i % COLUMNS) * stepX,
          y: origin.y + Math.floor(i / COLUMNS) * stepY,
        }),
      )
    }, doc.origin)
  }
  doc.flush()
  doc.undo.stopCapturing()
}

/** 新展开的镜头沿用全片的模型、分辨率和画质 */
function inheritSettings(engine: Engine, boardId: string, shotIds: ReadonlySet<string>) {
  const { doc } = engine
  const catalog = useCatalog.getState().catalog
  const fresh = [...expandedNodes(engine, boardId)].flatMap(([id, nodes]) =>
    shotIds.has(id) ? nodes : [],
  )
  const ids = new Set(fresh.map((el) => el.id))
  doc.ydoc.transact(() => {
    for (const stage of ['image', 'video'] as const) {
      const settings = inheritedSettings(engine, stage, ids, boardId)
      if (!Object.keys(settings).length) continue
      for (const el of fresh)
        if ((el.params?.source as ShotSource | undefined)?.role === stage)
          setParams(
            doc,
            el.id,
            fitSettings(catalog, stage, { ...el.params, ...settings }, settings),
          )
    }
  }, doc.origin)
}

/** 设置落到具体节点：画幅不同时像素尺寸跟着换算，模型不支持的取值改回可用值 */
function fitSettings(
  catalog: Catalog | null,
  stage: Stage,
  params: Record<string, unknown>,
  settings: Record<string, unknown>,
) {
  const info = findNode(catalog, stage === 'image' ? 'plein/image' : 'plein/video')
  if (!info) return settings
  const next = { ...info.defaults, ...params }
  const model = selectedModel(catalog, info, next)?.info
  const { patch } = adaptToModel(info, next, model, 0)
  const { options } = refitSize(next, model, String(next.aspectRatio ?? ''))
  return { ...settings, ...patch, ...(options === undefined ? {} : { options }) }
}

/** 视频模型支持的时长范围；没有限制时为空 */
export function durationRange(shot: { video?: CanvasElement }) {
  const catalog = useCatalog.getState().catalog
  const info = findNode(catalog, 'plein/video')
  const params = { ...info?.defaults, ...shot.video?.params }
  return (info && selectedModel(catalog, info, params)?.info.limits?.duration) || undefined
}

interface Fitted {
  no: number
  from: number
  to: number
  restore(): void
}

/** 视频模型对时长有范围限制：超出的镜头收到范围内，提交前告诉用户改了哪几镜。 */
function fitDurations(engine: Engine, requests: readonly GenerateRequest[]): Fitted[] {
  const { doc } = engine
  const fitted: Fitted[] = []
  for (const { boardId, shotIds } of requests) {
    const groups = expandedNodes(engine, boardId)
    const shots = shotsOf(doc.get(boardId))
    const next = shots.map((shot) => {
      if (!shotIds.includes(shot.id)) return shot
      const node = groups
        .get(shot.id)
        ?.find((el) => (el.params?.source as ShotSource | undefined)?.role === 'video')
      const range = durationRange({ video: node })
      if (!range) return shot
      const wanted = Math.round(shot.duration)
      const to = Math.min(range.max ?? wanted, Math.max(range.min ?? wanted, wanted))
      if (to === wanted) return shot
      const set = (duration: number) => {
        writeStoryboardShots(
          doc,
          boardId,
          shotsOf(doc.get(boardId)).map((item) =>
            item.id === shot.id ? { ...item, duration } : item,
          ),
        )
        syncExpanded(engine, boardId, [shot.id], 'unmodified')
      }
      fitted.push({ no: shot.no, from: shot.duration, to, restore: () => set(shot.duration) })
      return { ...shot, duration: to }
    })
    if (next.every((shot, i) => shot === shots[i])) continue
    writeStoryboardShots(doc, boardId, next)
    syncExpanded(engine, boardId, shotIds, 'unmodified')
  }
  doc.flush()
  return fitted
}

/** 这批用什么模型、什么分辨率、共多少秒，确认前写清楚 */
function describeRun(engine: Engine, role: Stage, rows: readonly StoryboardBatchRow[]) {
  const catalog = useCatalog.getState().catalog
  const info = findNode(catalog, role === 'image' ? 'plein/image' : 'plein/video')
  if (!info) return ''
  let seconds = 0
  let total = 0
  const lines = new Set(
    rows.map((row) => {
      const el = row.nodeId ? engine.doc.get(row.nodeId) : undefined
      const params = { ...info.defaults, ...el?.params }
      if (role === 'video') {
        const duration = Number(row.input?.params.duration ?? params.duration) || 0
        seconds += duration
        total += duration * row.calls
      }
      const model = selectedModel(catalog, info, params)?.info
      const resolution = params.resolution || model?.limits?.defaultResolution
      const own = optionRecord(optionRecord(params.options)[String(params.model ?? '')])
      const quality = typeof own.quality === 'string' ? QUALITY[own.quality] : undefined
      return [
        model?.title,
        resolution || tierOf(own.size),
        params.aspectRatio,
        quality && `${quality}画质`,
        role === 'video' && params.mode === 'frames' && '首尾帧',
        role === 'video' && params.mode === 'reference' && '全能参考',
      ]
        .filter(Boolean)
        .join(' · ')
    }),
  )
  const shots = total > seconds ? `，${rows.length} 个镜头共 ${seconds} 秒` : ''
  return [...lines].join('；') + shots + (total ? `，合计生成 ${total} 秒` : '')
}

function batchPrice(plans: readonly StoryboardBatchPlan[]) {
  const totals = new Map<string, number>()
  let unknownCalls = 0
  for (const { summary } of plans) {
    unknownCalls += summary.unknownCalls
    for (const { currency, amount } of summary.prices)
      totals.set(currency, (totals.get(currency) ?? 0) + amount)
  }
  const known = [...totals].map(([currency, amount]) =>
    currency === 'CNY' ? `约 ¥${amount.toFixed(2)}` : `约 ${amount.toFixed(2)} ${currency}`,
  )
  if (unknownCalls)
    known.push(known.length ? `另有 ${unknownCalls} 次暂无价格信息` : '暂无价格信息')
  return known.join('，')
}

const UNIT = { image: '张画面', video: '段视频' } as const

export interface GenerateRequest {
  boardId: string
  shotIds: string[]
}

/** 用户选了「不再问」的画布；重新打开应用后恢复询问 */
let freeRedo: string | null = null

/** 生成镜头画面或视频。单张画面直接开始；视频、多镜或要连带准备主体图时先报数量和费用。 */
export async function generateShots(
  engine: Engine,
  role: 'image' | 'video',
  requests: GenerateRequest[],
  {
    reuseExisting = false,
    ask = true,
    again = false,
  }: { reuseExisting?: boolean; ask?: boolean; again?: boolean } = {},
) {
  const ctx = context(engine)
  if (!ctx) return false
  let fitted: Fitted[] = []
  const cancel = () => {
    for (const item of fitted) item.restore()
    engine.doc.flush()
    return false
  }
  try {
    const plans: Array<{ boardId: string; plan: StoryboardBatchPlan }> = []
    for (const { boardId, shotIds } of requests) if (shotIds.length) ensureExpanded(engine, boardId)
    if (role === 'video') fitted = fitDurations(engine, requests)
    for (const { boardId, shotIds } of requests) {
      if (!shotIds.length) continue
      syncExpanded(engine, boardId, shotIds, 'unmodified')
      const preview = (sequenceId?: string) =>
        whenSynced(() =>
          api.storyboardBatchPreview(ctx.canvasId, boardId, {
            shotIds,
            role,
            reuseExisting,
            ...(sequenceId ? { sequenceId } : {}),
          }),
        )
      let plan = await preview()
      // 同一份分镜接了多个剪辑时用制作目标那份，没有就用第一份；用户不需要在这里选。
      const candidates = plan.scope?.sequenceIds ?? []
      if (!plan.summary.run && candidates.length > 1) {
        const target = engine.doc.get(boardId)?.production?.target?.sequenceId
        plan = await preview(target && candidates.includes(target) ? target : candidates[0])
      }
      plans.push({ boardId, plan })
    }
    if (useCanvas.getState().engine !== engine) return false
    const rows = plans.flatMap(({ plan }) => plan.rows)
    const run = rows.filter((row) => row.action === 'run')
    const blocked = rows.filter((row) => row.action === 'blocked')
    if (!run.length) {
      notify(
        blocked[0]
          ? `无法生成：${blocked[0].reason}`
          : `所选镜头均已有${role === 'image' ? '画面' : '视频'}`,
      )
      return cancel()
    }
    const targets = run.filter((row) => !row.prerequisite)
    const extra = run.length - targets.length
    // 视频每条候选分别调用，图片的一次调用可以生成多张。
    const main = targets.reduce(
      (n, row) => n + (role === 'video' ? row.calls : Number(row.input?.params.count) || 1),
      0,
    )
    const adjusted = fitted.length
      ? `已按模型支持的范围调整时长：${fitted
          .map((item) => `镜头 ${item.no}（${Math.round(item.from)} → ${item.to} 秒）`)
          .join('、')}。`
      : ''
    const using = describeRun(engine, role, targets)
    const price = batchPrice(plans.map(({ plan }) => plan))
    const calls = plans.reduce((n, { plan }) => n + plan.summary.calls, 0)
    // 审稿时一镜一镜重做视频：问过一次，用户说不用再问就不再打断
    const single = again && calls === 1
    if (single && role === 'video' && freeRedo !== ctx.canvasId) {
      const answer = await choiceDialog({
        title: '重新生成视频',
        message: [`${using}。`, `调用模型 1 次，${price}。`, adjusted].filter(Boolean).join('\n'),
        confirmLabel: '重新生成',
        alternateLabel: '重新生成，本次不再提示',
      })
      if (useCanvas.getState().engine !== engine) return false
      if (!answer) return cancel()
      if (answer === 'alternate') freeRedo = ctx.canvasId
    } else if (ask && !single && (role === 'video' || calls > 1)) {
      const ok = await confirmDialog({
        title: `生成 ${main} ${UNIT[role]}`,
        message: [
          using && `${using}。`,
          extra ? `将先生成 ${extra} 张主体图（缺少图片，或设定已更改）。` : '',
          `共调用模型 ${calls} 次，${price}。`,
          adjusted,
          ...blocked.map(
            (row) =>
              `${row.shotNo ? `镜头 ${row.shotNo}` : row.name}无法生成：${row.reason.replace(/。$/, '')}。`,
          ),
        ]
          .filter(Boolean)
          .join('\n'),
        confirmLabel: '开始生成',
      })
      if (useCanvas.getState().engine !== engine) return false
      if (!ok) return cancel()
    }
    for (const { boardId, plan } of plans)
      if (plan.summary.run)
        await whenSynced(() => api.storyboardBatchCommit(ctx.canvasId, boardId, plan.token))
    return true
  } catch (error) {
    notify((error as Error).message)
    return false
  }
}

/** 给镜头里提到的名字建好设定。 */
export async function createSubject(
  engine: Engine,
  input: { name: string; kind: CastSubjectKind; description?: string },
): Promise<string | undefined> {
  // 只自动沿用本项目存过的；其他项目的同名主体由用户在「主体」页选用
  const ctx = context(engine)
  if (!ctx) return undefined
  const entry = {
    kind: input.kind,
    name: input.name,
    // 剧情叙述里常带着别的人物和动作，只有人物才拿来当外观
    description:
      input.description || (input.kind === 'character' ? firstMention(engine, input.name) : ''),
  }
  const all = await castLibrary([entry])
  const library = all && {
    ...all,
    items: all.items.filter((item) => item.projectId && item.projectId === all.projectId),
  }
  if (useCanvas.getState().engine !== engine) return undefined
  const anchor =
    [...engine.doc.elements()].find((el) => el.nodeType === STORYBOARD_TYPE) ??
    [...engine.doc.elements()][0]
  engine.doc.undo.stopCapturing()
  let id: string | undefined
  if (anchor) {
    id = applyCast(engine, ctx.catalog, anchor.id, [entry], library).created[0]
    if (id) placeSubject(engine.doc, id, anchor.id)
    const card = id ? engine.doc.get(id) : undefined
    const node = card && subjectImageNode(engine.doc, card.id)
    if (node) {
      const style = filmStyle(engine)
      setParams(engine.doc, node.id, {
        prompt: subjectImagePrompt(card, style.text),
        planImages: style.images?.length ? { style: style.images } : undefined,
        creative: subjectDesign(engine, card),
      })
    }
  } else {
    const info = findNode(ctx.catalog, `plein/${input.kind}`)
    if (info) {
      id = placeElement(engine, { ...nodeElement(info), name: entry.name }, { x: 0, y: 0 })
      engine.selection.clear()
    }
  }
  engine.doc.flush()
  engine.doc.undo.stopCapturing()
  return id
}

/** 名字在镜头里指向这个主体（出场或说话） */
const refersTo = (
  doc: PleinDoc,
  subject: StudioSubject,
  name: string,
  binding?: ShotAssetBinding,
) => {
  const card = resolveShotAsset(doc, name, binding)
  return card ? card.id === subject.id : !subject.id && name.trim() === subject.name
}

/** 用资产库里的主体替换当前主体：镜头里的名字不变，形象、设定和音色改用所选的。 */
export async function applySavedSubject(engine: Engine, subject: StudioSubject, item: LibraryItem) {
  const ctx = context(engine)
  const input = placeInputOf(item)
  if (!ctx || !input) return undefined
  const { doc } = engine
  doc.undo.stopCapturing()
  const known = new Set([...doc.elements()].map((el) => el.id))
  const { id, notice } = await placeLibraryItem(
    engine,
    ctx.catalog,
    input,
    () => useCanvas.getState().engine === engine,
  )
  engine.selection.clear()
  const card = id ? doc.get(id) : undefined
  if (!id || !card) {
    if (notice) notify(notice)
    return undefined
  }
  if (id === subject.id) return id
  const anchor = [...doc.elements()].find((el) => el.nodeType === STORYBOARD_TYPE)
  if (!known.has(id) && anchor) placeSubject(doc, id, anchor.id)
  const binding = shotAssetBinding(card)
  doc.ydoc.transact(() => {
    for (const board of [...doc.elements()].filter((el) => el.nodeType === STORYBOARD_TYPE)) {
      const changed: string[] = []
      const shots = shotsOf(board).map((shot) => {
        const names = new Set(
          [...shot.characters, ...shot.dialogue.map((line) => line.character)].filter(
            (name) => name.trim() && refersTo(doc, subject, name, shot.assetBindings?.[name]),
          ),
        )
        if (!names.size) return shot
        changed.push(shot.id)
        return {
          ...shot,
          assetBindings: {
            ...shot.assetBindings,
            ...Object.fromEntries([...names].map((name) => [name, binding])),
          },
          dialogue: shot.dialogue.map((line) =>
            names.has(line.character) ? { ...line, speaker: binding } : line,
          ),
        }
      })
      if (!changed.length) continue
      writeStoryboardShots(doc, board.id, shots)
      syncExpanded(engine, board.id, changed, 'unmodified')
    }
    if (subject.id) deleteElements(doc, subjectElements(doc, new Set([subject.id])))
  }, doc.origin)
  doc.flush()
  doc.undo.stopCapturing()
  useLibrary.getState().markUsed(item.id)
  return id
}

const bigrams = (text: string) => {
  const chars = text.replace(/[^\p{L}\p{N}]/gu, '')
  return new Set(
    Array.from({ length: Math.max(0, chars.length - 1) }, (_, i) => chars.slice(i, i + 2)),
  )
}

/** 换了形象后，镜头描述里写着原来外观的部分跟着改；没写到外观的镜头不动。 */
export async function recastShots(
  engine: Engine,
  before: Pick<StudioSubject, 'name' | 'description'>,
  cardId: string,
  /** 刚从资产库写回、本机还没同步到时直接给出 */
  now?: string,
) {
  const { doc } = engine
  const card = doc.get(cardId)
  const to = (now ?? String(card?.params?.description ?? '')).trim()
  const from = before.description.trim()
  if (!card || !to || !from || to === from) return
  const looks = bigrams(from.replaceAll(before.name, ''))
  const fields = ['description', 'imagePrompt', 'motionPrompt'] as const
  /** 描述里会写到外观的几处文字，分段按序号 */
  const textsOf = (shot: Shot): Array<[(typeof fields)[number] | number, string]> => [
    ...fields.map((field) => [field, shot[field]] as [typeof field, string]),
    ...(shot.cuts ?? []).map((cut, i) => [i, cut.text] as [number, string]),
  ]
  const parts = [...doc.elements()]
    .filter((el) => el.nodeType === STORYBOARD_TYPE)
    .flatMap((board) =>
      shotsOf(board).flatMap((shot) => {
        const names = [...shot.characters, ...shot.dialogue.map((line) => line.character)]
        if (
          !names.some(
            (name) => resolveShotAsset(doc, name, shot.assetBindings?.[name])?.id === cardId,
          )
        )
          return []
        return textsOf(shot).flatMap(([field, text]) => {
          const hits = [...bigrams(text.replaceAll(before.name, ''))].filter((two) =>
            looks.has(two),
          )
          return hits.length || /[他她它]/.test(text)
            ? [{ boardId: board.id, shotId: shot.id, field, text, looks: hits.length > 0 }]
            : []
        })
      }),
    )
  if (!parts.some((part) => part.looks)) return
  useStudio.setState({ recasting: cardId })
  try {
    const label = (i: number) => `【第${i + 1}段】`
    const { text } = await api.rewritePrompt({
      mode: 'recast',
      recast: { name: before.name, from, to },
      text: parts.map((part, i) => `${label(i)}\n${part.text}`).join('\n\n'),
    })
    const next = parts.map((_, i) => {
      const start = text.indexOf(label(i))
      const end = i + 1 < parts.length ? text.indexOf(label(i + 1)) : text.length
      return start < 0 || end < start ? '' : text.slice(start + label(i).length, end).trim()
    })
    if (next.some((item) => !item)) throw new Error('镜头描述未能更新，请手动修改')
    if (useCanvas.getState().engine !== engine || doc.readOnly) return
    const changed = new Set<string>()
    const updateDescriptions = () => {
      for (const boardId of new Set(parts.map((part) => part.boardId))) {
        const ids: string[] = []
        const shots = shotsOf(doc.get(boardId)).map((shot) => {
          const now = new Map(textsOf(shot))
          const hits = parts.flatMap((part, i) =>
            // 等待期间用户改过的不覆盖
            part.boardId === boardId &&
            part.shotId === shot.id &&
            now.get(part.field) === part.text &&
            next[i] !== part.text
              ? [[part.field, next[i]!] as const]
              : [],
          )
          if (!hits.length) return shot
          ids.push(shot.id)
          changed.add(shot.id)
          const cuts = new Map(hits.filter(([field]) => typeof field === 'number'))
          return {
            ...shot,
            ...Object.fromEntries(hits.filter(([field]) => typeof field === 'string')),
            ...(cuts.size
              ? { cuts: shot.cuts!.map((cut, i) => ({ ...cut, text: cuts.get(i) ?? cut.text })) }
              : {}),
            edited: true,
          }
        })
        if (!ids.length) continue
        writeStoryboardShots(doc, boardId, shots)
        syncExpanded(engine, boardId, ids, 'unmodified')
      }
    }
    const undo = undoNotice(engine, () => doc.ydoc.transact(updateDescriptions, doc.origin))
    doc.flush()
    if (changed.size)
      useCanvas.getState().notify(`已按新形象更新 ${changed.size} 个镜头的描述`, undo)
  } catch (error) {
    notify(`镜头描述未更新：${(error as Error).message}`)
  } finally {
    useStudio.setState({ recasting: null })
  }
}

/** 把资产库里的主体加进本片；已经在片中的直接选中。 */
export async function addSavedSubject(engine: Engine, item: LibraryItem) {
  const ctx = context(engine)
  const input = placeInputOf(item)
  if (!ctx || !input) return undefined
  const known = new Set([...engine.doc.elements()].map((el) => el.id))
  const { id, notice } = await placeLibraryItem(
    engine,
    ctx.catalog,
    input,
    () => useCanvas.getState().engine === engine,
  )
  engine.selection.clear()
  if (!id) {
    if (notice) notify(notice)
    return undefined
  }
  const anchor = [...engine.doc.elements()].find((el) => el.nodeType === STORYBOARD_TYPE)
  if (!known.has(id) && anchor) placeSubject(engine.doc, id, anchor.id)
  engine.doc.flush()
  useLibrary.getState().markUsed(item.id)
  return id
}

/** 设定卡和只供它使用的参考图 */
function subjectElements(doc: PleinDoc, cards: ReadonlySet<string>) {
  const edges = [...doc.edges()]
  const images = [...cards].flatMap((id) =>
    edges.flatMap((edge) => {
      const source = edge.to[0] === id && edge.to[1] === 'references' && doc.get(edge.from[0])
      if (!source || (source.kind !== 'image' && source.nodeType !== 'plein/image')) return []
      return edges.every((e) => e.from[0] !== source.id || cards.has(e.to[0])) ? [source.id] : []
    }),
  )
  return [...new Set([...cards, ...images])]
}

/** 准备主体图：本项目存过的直接沿用，其余逐个生成。返回还需要生成的。 */
export async function reuseSaved(engine: Engine, subjects: readonly StudioSubject[]) {
  const { items, projectId } = await loadLibrary()
  const left: StudioSubject[] = []
  for (const subject of subjects) {
    const item = subject.images.length ? undefined : ownMatch(items, projectId, subject)
    if (!item || !coverOf(item) || !(await applySavedSubject(engine, subject, item)))
      left.push(subject)
  }
  return left
}

export async function drawSubjects(engine: Engine, subjects: readonly StudioSubject[]) {
  for (const subject of subjects) {
    const id =
      subject.id ??
      (await createSubject(engine, {
        name: subject.name,
        kind: subject.kind as CastSubjectKind,
        description: subject.description,
      }))
    if (!id || useCanvas.getState().engine !== engine) return false
    await generateSubjectImage(engine, id)
  }
  return true
}

/** 新主体接在已有主体后面；第一个放在剧本上方，不压住右边的分镜和镜头框。 */
function placeSubject(doc: PleinDoc, cardId: string, anchorId: string) {
  const ids = [
    cardId,
    ...[...doc.edges()].filter((edge) => edge.to[0] === cardId).map((edge) => edge.from[0]),
  ].filter((id) => !doc.get(id)?.parentId)
  const rects = ids.flatMap((id) => doc.worldRect(id) ?? [])
  const anchor = doc.worldRect(anchorId)
  if (!anchor || !rects.length) return
  const x = Math.min(...rects.map((r) => r.x))
  const y = Math.min(...rects.map((r) => r.y))
  const w = Math.max(...rects.map((r) => r.x + r.w)) - x
  const h = Math.max(...rects.map((r) => r.y + r.h)) - y
  const others = doc
    .children(null)
    .filter((el) => el.id !== cardId && SUBJECT_KINDS.some((kind) => kind.type === el.nodeType))
  const start = others.length
    ? { x: Math.min(...others.map((el) => el.x)), y: Math.max(...others.map((el) => el.y)) }
    : { x: anchor.x, y: anchor.y - h - FRAME_GAP * 2 }
  let spot = start
  // 一行放不下就再起一行，不拉成一长条
  for (let top = start.y; ; top += (others.length ? 1 : -1) * (h + FRAME_GAP)) {
    spot = findFreeSpot(doc, { ...start, y: top, w, h }, { ignore: ids, includeFrames: true })
    if (spot.x < start.x + (w + FRAME_GAP) * 4) break
  }
  for (const id of ids) {
    const el = doc.get(id)!
    updateElement(doc, id, {
      x: Math.round(el.x + spot.x - x),
      y: Math.round(el.y + spot.y - y),
    })
  }
}

/** 改主体的名字或设定；出图提示词没被手改过时一起更新。 */
export function updateSubject(
  engine: Engine,
  cardId: string,
  patch: { name?: string; description?: string },
) {
  const { doc } = engine
  const card = doc.get(cardId)
  if (!card || doc.readOnly) return
  const node = subjectImageNode(doc, cardId)
  const style = visualStyle(engine)
  const follows = node && node.params?.prompt === subjectImagePrompt(card, style)
  const next: CanvasElement = {
    ...card,
    ...(patch.name === undefined ? {} : { name: patch.name }),
    params: {
      ...card.params,
      ...(patch.description === undefined ? {} : { description: patch.description }),
    },
  }
  doc.undo.stopCapturing()
  doc.ydoc.transact(() => {
    if (patch.name !== undefined && !saveElementName(engine, cardId, patch.name)) return
    if (patch.description !== undefined) setParams(doc, cardId, { description: patch.description })
    if (follows) setParams(doc, node.id, { prompt: subjectImagePrompt(next, style) })
  }, doc.origin)
  doc.flush()
  doc.undo.stopCapturing()
}

/** 更换全片画风：镜头和主体的提示词一起更新，已生成的图不变。 */
export function setLook(engine: Engine, boardId: string, look: string, styleImages?: string[]) {
  const { doc } = engine
  if (doc.readOnly) return
  const before = filmStyle(engine)
  doc.undo.stopCapturing()
  doc.ydoc.transact(() => {
    rememberAcceptedPlan(doc, boardId)
    setParams(doc, boardId, { visualStyle: look, styleImages })
    if (!doc.get(boardId)?.params?.styleApart) return
    syncExpanded(
      engine,
      boardId,
      shotsOf(doc.get(boardId)).map((shot) => shot.id),
      'unmodified',
    )
    for (const card of [...doc.elements()]) {
      if (!SUBJECT_KINDS.some((kind) => kind.type === card.nodeType)) continue
      const node = subjectImageNode(doc, card.id)
      if (node?.params?.prompt !== subjectImagePrompt(card, before.text)) continue
      // 主体节点上单独移除过图片时，后续切换画风仍保留这次手改。
      const images = PlanImages.safeParse(node.params.planImages).data ?? {}
      const follows = samePresetImages(images.style, before.images)
      if (styleImages?.length) images.style = styleImages
      else delete images.style
      setParams(doc, node.id, {
        prompt: subjectImagePrompt(card, look),
        ...(follows ? { planImages: Object.keys(images).length ? images : undefined } : {}),
      })
    }
  }, doc.origin)
  doc.flush()
  doc.undo.stopCapturing()
}

/** 更正主体类型：参考图要求随类型更新，已有图片保留；一步撤销。 */
export function setSubjectKind(
  engine: Engine,
  changes: ReadonlyArray<{ id: string; kind: CastSubjectKind }>,
) {
  const { doc } = engine
  if (doc.readOnly) return
  const style = visualStyle(engine)
  doc.undo.stopCapturing()
  doc.ydoc.transact(() => {
    for (const { id, kind } of changes) {
      const card = doc.get(id)
      const nodeType = SUBJECT_KINDS.find((item) => item.kind === kind)!.type
      if (!card || card.nodeType === nodeType) continue
      const node = subjectImageNode(doc, id)
      const follows = node && node.params?.prompt === subjectImagePrompt(card, style)
      // 自动填的剧情叙述里有别的人物和动作，留着会把物件画成人
      const plot = firstMention(engine, card.name?.trim() ?? '')
      const next = {
        ...card,
        nodeType,
        params:
          kind !== 'character' && plot && String(card.params?.description ?? '').trim() === plot
            ? { ...card.params, description: '' }
            : card.params,
      }
      updateElement(doc, id, { nodeType })
      if (next.params !== card.params) setParams(doc, id, { description: '' })
      if (follows)
        setParams(doc, node.id, {
          prompt: subjectImagePrompt(next, style),
          aspectRatio: REFERENCE_IMAGES[kind].aspect,
          ...(JSON.stringify(node.params?.creative) === JSON.stringify(subjectDesign(engine, card))
            ? { creative: subjectDesign(engine, next) }
            : {}),
        })
    }
  }, doc.origin)
  doc.flush()
  doc.undo.stopCapturing()
}

/** 单独调过出图参数的节点，生成时不再套用全片设置 */
const tuned = new Set<string>()

const untouched = (node: CanvasElement) => !node.results?.length && !tuned.has(node.id)

/** 主体参考图的提示词和生成设置；还没有出图节点时给出将要使用的值 */
export function subjectDraw(engine: Engine, card: CanvasElement) {
  const node = subjectImageNode(engine.doc, card.id)
  const standard = subjectImagePrompt(card, visualStyle(engine))
  const fresh = !node || untouched(node)
  return {
    prompt: String(node?.params?.prompt ?? standard),
    standard,
    settings: {
      ...pickSettings(node?.params),
      ...(fresh ? inheritedSettings(engine, 'image', new Set(node ? [node.id] : [])) : {}),
    },
    ratio: String(
      node?.params?.aspectRatio ??
        REFERENCE_IMAGES[
          (SUBJECT_KINDS.find((item) => item.type === card.nodeType)?.kind ??
            'prop') as CastSubjectKind
        ].aspect,
    ),
  }
}

/** 改主体参考图的提示词或生成设置，不运行 */
export function setSubjectDraw(engine: Engine, cardId: string, patch: Record<string, unknown>) {
  const ctx = context(engine)
  const card = engine.doc.get(cardId)
  if (!ctx || !card) return
  const { settings } = subjectDraw(engine, card)
  engine.doc.undo.stopCapturing()
  const id =
    subjectImageNode(engine.doc, cardId)?.id ?? newSubjectImage(engine, ctx.catalog, cardId)
  const node = id ? engine.doc.get(id) : undefined
  if (node) {
    const next = { ...settings, ...patch }
    setParams(engine.doc, node.id, {
      ...fitSettings(ctx.catalog, 'image', { ...node.params, ...next }, next),
    })
    if (Object.keys(patch).some((key) => key !== 'prompt')) tuned.add(node.id)
    engine.doc.flush()
  } else notify('没有可用的图片模型，请先在设置中启用')
  engine.doc.undo.stopCapturing()
}

/** 删除主体：从全部镜头中移除，设定和它专用的参考图一起删掉；一步撤销。 */
export function removeSubjects(engine: Engine, subjects: readonly StudioSubject[]) {
  const { doc } = engine
  if (doc.readOnly || !subjects.length) return
  const cards = new Set(subjects.flatMap((subject) => subject.id ?? []))
  const names = new Set(subjects.map((subject) => subject.name))
  const removeCards = () => {
    for (const board of [...doc.elements()].filter((el) => el.nodeType === STORYBOARD_TYPE)) {
      const changed: string[] = []
      const shots = shotsOf(board).map((shot) => {
        const gone = shot.characters.filter((name) => {
          const card = resolveShotAsset(doc, name, shot.assetBindings?.[name])
          return card ? cards.has(card.id) : names.has(name)
        })
        if (!gone.length) return shot
        changed.push(shot.id)
        return {
          ...shot,
          characters: shot.characters.filter((name) => !gone.includes(name)),
          assetBindings: Object.fromEntries(
            Object.entries(shot.assetBindings ?? {}).filter(([name]) => !gone.includes(name)),
          ),
          edited: true,
        }
      })
      if (!changed.length) continue
      writeStoryboardShots(doc, board.id, shots)
      syncExpanded(engine, board.id, changed, 'unmodified')
    }
    deleteElements(doc, subjectElements(doc, cards))
  }
  const undo = undoNotice(engine, () => doc.ydoc.transact(removeCards, doc.origin))
  doc.flush()
  useCanvas
    .getState()
    .notify(
      subjects.length > 1 ? `已删除 ${subjects.length} 个主体` : `已删除「${subjects[0]!.name}」`,
      undo,
    )
}

const filmStyle = (engine: Engine) => {
  for (const el of engine.doc.elements())
    if (
      el.nodeType === STORYBOARD_TYPE &&
      typeof el.params?.visualStyle === 'string' &&
      el.params.visualStyle.trim()
    )
      return { text: el.params.visualStyle, images: presetImagesOf(el.params.styleImages) }
  return { text: '', images: undefined }
}
const visualStyle = (engine: Engine) => filmStyle(engine).text

/** 定妆、场景、道具各取相关的美术设定。构图和表演动作留给实际镜头。 */
function subjectDesign(engine: Engine, card: CanvasElement) {
  const board = [...engine.doc.elements()].find((el) => el.nodeType === STORYBOARD_TYPE)
  const design = designOf(board?.params?.creativeDefaults)
  const shared = designSubset(design, ['era', 'material', 'palette', 'negative'])
  if (card.nodeType === 'plein/character')
    return mergeDesign(shared, designSubset(design, ['wardrobe']))
  if (card.nodeType === 'plein/scene')
    return mergeDesign(shared, designSubset(design, ['weather', 'timeOfDay']))
  return mergeDesign(shared, {})
}

function newSubjectImage(engine: Engine, catalog: Catalog | null, cardId: string) {
  const { text, images } = filmStyle(engine)
  const id = addSubjectImage(engine.doc, nodeFactory(catalog), cardId, text, images)
  const card = engine.doc.get(cardId)
  const creative = card && subjectDesign(engine, card)
  if (id && creative) setParams(engine.doc, id, { creative })
  return id
}

/** 给主体出一张参考图：没有出图节点就先配好，再运行。 */
export async function generateSubjectImage(engine: Engine, cardId: string) {
  const ctx = context(engine)
  if (!ctx) return
  engine.doc.undo.stopCapturing()
  const node =
    subjectImageNode(engine.doc, cardId)?.id ?? newSubjectImage(engine, ctx.catalog, cardId)
  engine.doc.undo.stopCapturing()
  if (!node) return notify('没有可用的图片模型，请先在设置中启用')
  const el = engine.doc.get(node)
  // 还没单独调过的，和镜头画面用同一套模型与画质
  if (el && untouched(el)) {
    const settings = inheritedSettings(engine, 'image', new Set([node]))
    if (Object.keys(settings).length)
      setParams(
        engine.doc,
        node,
        fitSettings(ctx.catalog, 'image', { ...el.params, ...settings }, settings),
      )
    engine.doc.flush()
  }
  await runAndAdopt(engine, node)
}

/** 重新生成主体图和配音时，只有这次任务因常规重跑而保留的候选才自动换上。 */
export async function runAndAdopt(engine: Engine, nodeId: string) {
  const { doc } = engine
  const before = doc.get(nodeId)
  const target = doc.elementMaps.get(nodeId)
  const started = await startRun(engine, nodeId)
  // 第一次生成由服务端决定是否采用。
  if (!started?.runId || !before?.results?.length) return
  const { canvasId, runId } = started
  const previous = currentResult(before)?.id
  const unchanged = (el: CanvasElement | undefined): el is CanvasElement => {
    const canvas = useCanvas.getState()
    return (
      !!el &&
      !doc.readOnly &&
      !el.locked &&
      canvas.engine === engine &&
      canvas.canvasId === canvasId &&
      doc.elementMaps.get(nodeId) === target &&
      el.adoptionRevision === before.adoptionRevision &&
      currentResult(el)?.id === previous
    )
  }
  const adopt = async (resultId: string) => {
    // 运行成功也可能是输入已改、运行被取代等情形；按本次运行的入库原因核对。
    const job = await api.canvasJob(canvasId, runId).catch(() => undefined)
    const now = doc.get(nodeId)
    if (
      !unchanged(now) ||
      now.run?.id !== runId ||
      now.run.status !== 'succeeded' ||
      now.results?.[0]?.id !== resultId ||
      now.results[0].runId !== runId
    )
      return
    if (!job) {
      notify('无法核对本次生成结果，已保留原选择，可在候选中手动采用')
      return
    }
    if (
      job.id === runId &&
      job.nodeId === nodeId &&
      job.status === 'succeeded' &&
      job.recovery?.state === 'stored' &&
      job.recovery.held === 'candidate_only' &&
      job.recovery.resultIds?.includes(resultId)
    )
      adoptResultManually(doc, nodeId, resultId)
  }
  const settle = () => {
    const el = doc.get(nodeId)
    if (!unchanged(el)) return stop()
    if (el.run?.id === before.run?.id) return // 本次运行尚未同步到本地
    if (el.run?.id !== runId) return stop()
    if (el.run.status === 'queued' || el.run.status === 'running') return
    stop()
    const result = el.results?.[0]
    if (el.run.status === 'succeeded' && result?.runId === runId && result.id !== previous)
      void adopt(result.id)
  }
  const unsubscribe = doc.subscribe((change) => {
    if (change.elements.has(nodeId)) settle()
  })
  const leave = useCanvas.subscribe((state) => {
    if (state.engine !== engine || state.canvasId !== canvasId) stop()
  })
  const stop = () => {
    unsubscribe()
    leave()
  }
  // 任务可能在启动请求返回前就已完成。
  settle()
}

async function startRun(engine: Engine, nodeId: string) {
  const ctx = context(engine)
  if (!ctx) return
  try {
    const started = await whenSynced(nodeRunRequest(engine, ctx.canvasId, nodeId))
    return { canvasId: ctx.canvasId, runId: started.runId }
  } catch (error) {
    notify((error as Error).message)
  }
}

export async function runById(engine: Engine, nodeId: string) {
  return !!(await startRun(engine, nodeId))
}

/** 从剧本拆镜头：没有分镜表时在后台建好并接上。 */
export async function splitScript(
  engine: Engine,
  scriptId: string,
  params: {
    aspectRatio?: '9:16' | '16:9'
    shotCount?: number
    prompt?: string
    visualStyle?: string
    styleImages?: string[]
    creativeDefaults?: CreativeDesign
    defaultDuration?: number
    model?: string
  },
) {
  const ctx = context(engine)
  if (!ctx) return undefined
  const { doc } = engine
  const story = doc.get(scriptId)?.text ?? ''
  for (const item of await savedInStory(engine, story))
    await createSubject(engine, { name: item.name.trim(), kind: item.kind as CastSubjectKind })
  if (useCanvas.getState().engine !== engine) return undefined
  let board = connectedBoard(doc, scriptId)
  if (!board) {
    const info = findNode(ctx.catalog, STORYBOARD_TYPE)
    const source = doc.get(scriptId)
    const rect = doc.worldRect(scriptId)
    const port = source?.kind === 'markdown' ? textPort(engine, scriptId) : undefined
    if (!info || !rect || !port) {
      notify('无法拆分镜头：分镜功能不可用')
      return undefined
    }
    board = placeElement(
      engine,
      nodeElement(info),
      { x: rect.x + rect.w + 96, y: rect.y + rect.h / 2 },
      { elementId: scriptId, side: 'out', port },
    )
    engine.selection.clear()
  }
  setParams(doc, board, { ...params, knownSubjects: knownSubjects(engine, story) })
  doc.flush()
  rememberFilm(engine, { ...doc.get(board)?.params, ...params })
  void nameAfterStory(story)
  return (await runById(engine, board)) ? board : undefined
}

function textPort(engine: Engine, id: string) {
  const el = engine.doc.get(id)
  return el && elementPorts(el)?.outputs.find((port) => port.id === 'text')
}

/** 只修改已有镜头，不因套用组合创建生成节点。已手动改过的节点仍由分镜同步规则保护。 */
export function applyBoardBundle(
  engine: Engine,
  boardId: string,
  bundle: BundleApplication,
  parts: CameraParts,
) {
  const { doc } = engine
  const catalog = useCatalog.getState().catalog
  if (doc.readOnly || !doc.has(boardId)) return
  const style = bundle.design.style
  if (style) setLook(engine, boardId, style.template, style.images)
  const shots = shotsOf(doc.get(boardId)).map((shot) =>
    designShot(shot, bundle.design, bundle.duration, parts),
  )
  if (!shots.length) return
  writeStoryboardShots(doc, boardId, shots)
  const ids = shots.map((s) => s.id)
  syncExpanded(engine, boardId, ids, 'unmodified')
  const groups = expandedNodes(engine, boardId)
  for (const id of ids) {
    for (const node of groups.get(id) ?? []) {
      const source = node.params?.source as ShotSource | undefined
      const role = source?.role
      if (source?.detached || (role !== 'image' && role !== 'video')) continue
      const settings: Record<string, unknown> = { ...bundle[role] }
      delete settings.duration
      if (bundle.aspectRatio) settings.aspectRatio = bundle.aspectRatio
      if (Object.keys(settings).length)
        setParams(
          doc,
          node.id,
          fitSettings(catalog, role, { ...node.params, ...settings }, settings),
        )
    }
  }
}
