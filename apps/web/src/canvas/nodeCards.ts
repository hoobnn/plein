import { shotSeconds } from '../ui/format'
import { type Engine, NODE_LAYOUT } from '@plein/canvas-core'
import { type CanvasElement, primaryResult, type Edge, type Rect, type RunStatus } from '@plein/doc'
import { useCanvas } from '../stores/canvas'
import {
  ANIMATIC_TYPE,
  MOTION_TYPE,
  SEQUENCE_TYPE,
  ASSET_NODE_TYPES,
  presetsFor,
  profileEmpty,
  profileOf,
  profileSize,
  STAGE_TYPE,
  STORYBOARD_TYPE,
  createMentionIndex,
  type MentionIndex,
} from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { useCatalog } from '../stores/catalog'
import { STALE_TEXT, STALE_HINT, useStale } from '../features/runs/stale'
import { type IconName, iconElement } from '../ui/icons'
import { findNode, isPure, promptKey, targetImages, mentionTargets } from './nodes'
import { renderMentionText } from './mentionText'
import {
  clock,
  describeActive,
  describeFailure,
  openProviderSettings,
  RUN_STEPS,
} from './runStatus'
import { shotsOf } from '../features/storyboard/model'
import { clipOverlay, SettleTimer } from './occlusion'
import { cancelRequestKey, useCancelRequests } from '../features/runs/cancelRequests'
import { runRequestKey, useRunRequests } from '../features/runs/runRequests'
import { requestElementRename } from './rename'
import { outlineIcon, outlineTitle, outlineType } from './outline'

type PromptPreset = Catalog['prompts'][number]

export interface NodeCardActions {
  canvasId: string | null
  play(id: string): void
  run(id: string, check?: { retryOf: string }): void
  cancel(id: string, runId?: string): void
  /** 空节点上的“尝试”：套用提示词预设并聚焦生成器 */
  applyPreset(id: string, preset: PromptPreset): void
  /** 资产卡上参考图缩略图的地址 */
  thumbUrl(assetId: string): string
}

interface Card {
  root: HTMLDivElement
  w: number
  h: number
  selected: boolean
  glyph: HTMLSpanElement
  title: HTMLButtonElement
  status: HTMLSpanElement
  nav: HTMLSpanElement
  count: HTMLSpanElement
  editMotion: HTMLButtonElement
  body: HTMLDivElement
  progress: HTMLDivElement
  /** 运行中浮层：建一次，之后只改文字，转圈和步骤的动画不会被打断 */
  live?: LiveBox
  /** 上次渲染的签名，没变化就不碰 DOM */
  sig: string
  /** 同一文档快照复用候选解析，其他卡片的改动不重扫历史。 */
  output?: ReturnType<typeof cardOutput>
}

interface LiveBox {
  nodeId: string
  cancel: HTMLButtonElement
  box: HTMLDivElement
  label: HTMLSpanElement
  detail: HTMLSpanElement
  steps: HTMLOListElement
  time: HTMLSpanElement
}

const STATUS_TEXT: Record<RunStatus, string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '',
  failed: '失败',
  canceled: '已取消',
}

/** 按输出类型的图标，标题前和空节点中央用 */
const GLYPHS: Record<string, IconName> = {
  image: 'image',
  video: 'video',
  audio: 'audio',
  text: 'text',
  json: 'json',
}

/** 卡片上的按钮：图标按钮传 icon，文字按钮传 text */
function button(cls: string, label: string, content: { text: string } | { icon: IconName }) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = cls
  b.title = label
  b.setAttribute('aria-label', label)
  if ('icon' in content) b.appendChild(iconElement(content.icon, 14))
  else b.textContent = content.text
  return b
}

/** 资产卡按类别区分图标，与资产库的分类一致 */
const CARD_GLYPHS: Record<string, IconName> = {
  'plein/scene': 'scene',
  'plein/prop': 'puzzle',
  'plein/style': 'palette',
  'plein/effect': 'wand',
}

function glyphOf(el: CanvasElement, kind: string): IconName {
  if (el.nodeType === STORYBOARD_TYPE) return 'story'
  if (el.nodeType === STAGE_TYPE) return 'cube'
  if (el.nodeType && ASSET_NODE_TYPES.has(el.nodeType))
    return CARD_GLYPHS[el.nodeType] ?? 'character'
  if (el.nodeType === SEQUENCE_TYPE || el.nodeType === ANIMATIC_TYPE) return 'timeline'
  return GLYPHS[kind] ?? 'text'
}

/**
 * 节点卡片的 DOM 层（正常细节下）：
 * - 标题行在卡片外上方：类型图标、名称，右侧是状态和候选切换；
 * - 卡片本体就是结果（图片 / 视频封面由 GPU 画，这里透明），没有结果时显示类型图标和“尝试”预设；
 * - 生成中在卡片中央显示进度和取消，失败显示原因和重试。
 * 卡片本身不接收指针事件（拖动、选择照常交给画布），只有按钮可点。
 */
export class NodeCards {
  private mentions?: MentionIndex
  private mentionsDirty = true
  private mentionKey = ''
  /** 可引用元素变了就递增：卡片签名里放它，不必每张卡片都带上整份清单 */
  private mentionVersion = 0
  /** 连进各资产卡参考图端口的边，本次内容同步里按需建一次 */
  private references: Map<string, Edge[]> | null = null
  /** 平移、拖动停下后补一次控件可聚焦状态 */
  private settle = new SettleTimer(() => this.sync(false))
  private cards = new Map<string, Card>()
  private viewport: Rect | undefined
  private disposers: Array<() => void> = []
  /** 有节点在运行时每秒走一次：已用时长、重试倒计时 */
  private ticker: ReturnType<typeof setInterval> | undefined

  constructor(
    private engine: Engine,
    private root: HTMLElement,
    private actions: NodeCardActions,
  ) {
    this.disposers.push(
      // 预览几何和视口变化复用正文，文档变化才重新推导引用与参考图。
      engine.onViewChange(({ content }) => this.sync(content, content)),
      engine.onMove(() => {
        const next = engine.camera.viewRect
        const prev = this.viewport
        if (
          !prev ||
          next.x !== prev.x ||
          next.y !== prev.y ||
          next.w !== prev.w ||
          next.h !== prev.h
        ) {
          // 卡片随容器变换；进出视口的由 onViewChange 处理
          this.viewport = next
          this.settle.schedule()
        }
      }),
      // 只有选中状态变了的卡片需要重画
      engine.selection.onChange(() => this.sync(false, false)),
      useCatalog.subscribe(() => {
        for (const c of this.cards.values()) c.sig = ''
        this.sync()
      }),
      useStale.subscribe(() => this.sync()),
      useCancelRequests.subscribe(() => this.tick()),
      useRunRequests.subscribe(() => this.sync()),
    )
    this.sync()
  }

  /**
   * content 为 false 时复用正文，只更新位置、裁剪和选中状态；
   * settled 为 false 表示视图还在连续变化，读布局的部分推迟到停下来之后。
   */
  sync(content = true, settled = true) {
    if (settled) this.settle.cancel()
    else this.settle.schedule()
    const { engine } = this
    const viewport = engine.camera.viewRect
    this.viewport = viewport
    if (content) {
      this.mentionsDirty = true
      this.references = null
    }
    const want = new Map<string, CanvasElement>()
    if (engine.highDetail) {
      // 撤销创建时，可见集合和选区会比场景晚一帧更新。只保留仍存在的快照。
      for (const id of engine.visibleIds) {
        const el = engine.scene.get(id)
        if (el && (el.kind === 'node' || (el.kind !== 'frame' && engine.selection.has(id))))
          want.set(id, el)
      }
    }
    for (const [id, c] of this.cards) {
      if (!want.has(id)) {
        c.root.remove()
        this.cards.delete(id)
      }
    }
    for (const [id, el] of want) {
      const rect = engine.scene.rect(id)
      if (!rect) continue
      let card = this.cards.get(id)
      const resized = card && (card.w !== rect.w || card.h !== rect.h)
      const selected = engine.selection.has(id)
      const render = content || !card || resized || card.selected !== selected
      if (!card) {
        card = this.create(id)
        this.cards.set(id, card)
      }
      card.root.style.transform = `translate(${rect.x}px, ${rect.y}px)`
      if (card.w !== rect.w) {
        card.root.style.width = `${rect.w}px`
        card.w = rect.w
      }
      if (card.h !== rect.h) {
        card.root.style.height = `${rect.h}px`
        card.h = rect.h
      }
      // 缩放卡片跨过预设展示阈值时仍要更新正文，纯位移只改位置和裁剪。
      if (render) this.render(card, el, selected)
      card.selected = selected
      clipOverlay(card.root, engine.scene, id, rect, NODE_LAYOUT.title, viewport, settled)
    }
    const ticking = [...this.cards.values()].some((c) => c.live)
    if (ticking && !this.ticker) this.ticker = setInterval(() => this.tick(), 1000)
    else if (!ticking && this.ticker) {
      clearInterval(this.ticker)
      this.ticker = undefined
    }
  }

  /** 只刷新运行中卡片的时间和文字，不重建 DOM */
  private tick() {
    for (const [id, card] of this.cards) {
      const run = this.engine.scene.get(id)?.run
      if (!run || !card.live) continue
      this.updateLive(card, run)
    }
  }

  destroy() {
    this.settle.cancel()
    clearInterval(this.ticker)
    for (const d of this.disposers) d()
    for (const c of this.cards.values()) c.root.remove()
    this.cards.clear()
  }

  private create(id: string): Card {
    const root = document.createElement('div')
    root.className = 'plein-node'
    root.style.setProperty('--node-title', `${NODE_LAYOUT.title}px`)

    const head = document.createElement('div')
    head.className = 'plein-node-head'
    const glyph = document.createElement('span')
    glyph.className = 'plein-node-glyph'
    const title = document.createElement('button')
    title.type = 'button'
    title.className = 'plein-node-title'
    title.title = '修改名称并同步引用'
    title.addEventListener('pointerdown', (event) => event.stopPropagation())
    title.addEventListener('dblclick', (event) => event.stopPropagation())
    title.addEventListener('click', (event) => {
      event.stopPropagation()
      this.engine.selection.set([id])
      void requestElementRename(this.engine, id)
    })
    const status = document.createElement('span')
    status.className = 'plein-node-status'
    const nav = document.createElement('span')
    nav.className = 'plein-node-nav'
    const prev = button('plein-node-btn', '上一个结果', { icon: 'chevronLeft' })
    const count = document.createElement('span')
    count.className = 'plein-node-count'
    const next = button('plein-node-btn', '下一个结果', { icon: 'chevronRight' })
    nav.append(prev, count, next)
    const editMotion = button('plein-node-btn', '编辑动态合成', { icon: 'pencil' })
    editMotion.hidden = true
    editMotion.addEventListener('click', (event) => {
      event.stopPropagation()
      useCanvas.getState().openMotion(id)
    })
    head.append(glyph, title, status, editMotion, nav)

    const body = document.createElement('div')
    body.className = 'plein-node-body'
    const progress = document.createElement('div')
    progress.className = 'plein-node-progress'

    root.append(head, body, progress)
    this.root.appendChild(root)

    const step = (d: number) => {
      const el = this.engine.scene.get(id)
      if (!el) return
      const { list, index: i } = cardOutput(el)
      const target =
        list[i < 0 ? (d > 0 ? 0 : list.length - 1) : (i + d + list.length) % list.length]
      if (target)
        useCanvas
          .getState()
          .view({ kind: 'result', nodeId: id, resultId: target.id, name: el.name ?? '候选审片' })
    }
    prev.addEventListener('click', () => step(-1))
    next.addEventListener('click', () => step(1))

    return {
      root,
      w: Number.NaN,
      h: Number.NaN,
      selected: false,
      glyph,
      title,
      status,
      nav,
      count,
      editMotion,
      body,
      progress,
      sig: '',
    }
  }

  private referenceEdges(id: string): Edge[] {
    if (!this.references) {
      this.references = new Map()
      for (const e of this.engine.doc.edges()) {
        if (e.to[1] !== 'references') continue
        const list = this.references.get(e.to[0])
        if (list) list.push(e)
        else this.references.set(e.to[0], [e])
      }
    }
    return this.references.get(id) ?? []
  }

  /** 有引用的卡片才依赖名称索引，同一批变更只需构建一次。 */
  private syncMentions() {
    if (this.mentionsDirty) {
      const targets = mentionTargets(this.engine)
      const key = JSON.stringify(targets)
      if (!this.mentions || key !== this.mentionKey) {
        this.mentionKey = key
        this.mentions = createMentionIndex(targets)
        this.mentionVersion++
      }
      this.mentionsDirty = false
    }
    return this.mentionVersion
  }

  private renderText(root: HTMLElement, text: string, self: string) {
    renderMentionText(
      root,
      text,
      this.mentions ?? [],
      (id) => {
        this.engine.selection.set([id])
        this.engine.zoomToFit([id])
      },
      self,
    )
  }

  private render(card: Card, el: CanvasElement, selected: boolean) {
    const catalog = useCatalog.getState().catalog
    // 导入的图片、视频、音频和文本也共用可编辑标题；只在选中时显示。
    if (el.kind !== 'node') {
      if (card.output) {
        card.output = undefined
        card.live = undefined
        card.sig = ''
        card.root.title = ''
        delete card.root.dataset.status
        delete card.root.dataset.stale
        card.status.title = ''
        card.status.textContent = ''
        card.body.className = 'plein-node-body'
        card.body.replaceChildren()
      }
      card.root.dataset.kind = outlineType(el)
      card.root.dataset.selected = String(selected)
      card.title.textContent = outlineTitle(el, catalog)
      card.title.setAttribute('aria-label', `重命名：${card.title.textContent}`)
      card.title.disabled = this.engine.doc.readOnly
      card.glyph.replaceChildren(iconElement(outlineIcon(outlineType(el)), 14))
      card.body.hidden = true
      card.progress.hidden = true
      card.nav.hidden = true
      card.editMotion.hidden = true
      return
    }
    const info = findNode(catalog, el.nodeType)
    const pure = info ? isPure(info) : false
    const pk = info ? promptKey(info) : undefined
    const key = pure ? pk : undefined
    const thumbs =
      el.nodeType && ASSET_NODE_TYPES.has(el.nodeType)
        ? targetImages(this.engine, el, this.referenceEdges(el.id))
        : []
    const board = el.nodeType === STORYBOARD_TYPE
    const asset = ASSET_NODE_TYPES.has(el.nodeType ?? '')
    if (card.output?.el !== el) card.output = cardOutput(el)
    const { list, cur, index } = card.output
    const body = asset
      ? el.params?.description
      : key
        ? el.params?.[key]
        : cur?.value.type === 'text'
          ? cur.value.text
          : undefined
    const hasMention = typeof body === 'string' && body.includes('@')
    const sig = JSON.stringify([
      thumbs,
      el.nodeType,
      card.w,
      card.h,
      el.name,
      this.engine.doc.readOnly,
      el.run,
      useRunRequests.getState().pending.has(runRequestKey(this.actions.canvasId, el.id)),
      useStale.getState().nodes.get(el.id),
      // 协作者可判废正被本机采用的候选，采用字段未变，生效主输出却会消失。
      cur?.id,
      index,
      list.length,
      list[0]?.id,
      pk ? el.params?.[pk] : undefined,
      selected,
      Boolean(info),
      board ? el.params?.shots : undefined,
      el.params?.profile,
      hasMention ? this.syncMentions() : undefined,
    ])
    if (sig === card.sig) return
    card.sig = sig

    const run = el.run
    const active = run?.status === 'running' || run?.status === 'queued'
    const awaitingAdoption = !active && run?.status !== 'failed' && !cur && list.length > 0
    const kind = info?.outputs[0]?.type ?? ''
    card.root.dataset.status = run?.status ?? 'idle'
    card.root.dataset.kind = kind
    card.root.dataset.selected = String(selected)
    card.title.textContent = el.name ?? info?.title ?? el.nodeType ?? '节点'
    card.title.setAttribute('aria-label', `重命名：${card.title.textContent}`)
    card.title.disabled = this.engine.doc.readOnly
    card.glyph.replaceChildren(iconElement(glyphOf(el, kind), 14))

    let status = run ? STATUS_TEXT[run.status] : ''
    // 任务历史保留取消事实；画布已明确采用该任务取回的结果时展示当前可用状态。
    if (run?.status === 'canceled' && cur?.runId === run.id) status = '已取回'
    const view = run && active ? describeActive(run, Date.now()) : undefined
    if (view) {
      status = view.retrying ? '重试中' : view.label
    }
    // 参数或上游改过、结果已经过期：运行中、失败时以运行状态为准
    const stale =
      active || run?.status === 'failed' ? undefined : useStale.getState().nodes.get(el.id)
    if (stale) status = STALE_TEXT[stale]
    if (awaitingAdoption) status = '待采用'
    card.root.dataset.stale = stale ?? ''
    card.status.title = awaitingAdoption
      ? '候选尚未采用，下游暂不使用；查看候选后选择采用'
      : stale
        ? STALE_HINT[stale]
        : ''
    card.status.textContent = status
    // 不知道进度时进度条换成来回流动的光，一眼能看出没卡住
    const progress = view?.progress
    card.progress.hidden = !view || view.retrying
    card.progress.classList.toggle('is-indeterminate', !!view && !view.retrying && progress == null)
    card.progress.style.transform =
      progress == null ? '' : `scaleX(${Math.min(1, Math.max(0, progress))})`

    const v = cur?.value
    card.nav.hidden = list.length < 2
    card.count.textContent = cur ? `${index + 1}/${list.length}` : `待采用 · ${list.length}`

    card.editMotion.hidden = el.nodeType !== MOTION_TYPE
    const editHint =
      el.nodeType === SEQUENCE_TYPE
        ? '双击编辑序列'
        : el.nodeType === ANIMATIC_TYPE
          ? '双击编辑节奏样片'
          : el.nodeType === MOTION_TYPE
            ? '双击编辑动态合成'
            : undefined
    card.root.title = editHint ?? ''
    card.body.hidden = false
    card.body.className = 'plein-node-body'
    if (!info) {
      card.body.textContent = `未安装的节点类型：${el.nodeType ?? '未知'}`
      card.body.classList.add('is-hint')
    } else if (thumbs.length || (el.nodeType && ASSET_NODE_TYPES.has(el.nodeType))) {
      // 资产卡：参考图一字排开，下面是设定
      const strip = document.createElement('div')
      strip.className = 'plein-node-thumbs'
      for (const id of thumbs.slice(0, 4)) {
        const img = document.createElement('img')
        img.src = this.actions.thumbUrl(id)
        img.alt = ''
        strip.appendChild(img)
      }
      if (!thumbs.length) strip.textContent = '从左侧连入 2–4 张多角度参考图'
      const text = document.createElement('div')
      this.renderText(text, String(el.params?.description ?? '') || '在下方写设定', el.id)
      text.className = el.params?.description ? '' : 'plein-node-muted'
      card.body.replaceChildren(strip, ...profileRow(el), text)
      card.body.classList.add('is-text')
    } else if (board && !active && shotsOf(el).length) {
      // 分镜：镜号 / 景别 / 画面的小表，双击打开完整表格
      const shots = shotsOf(el)
      const ol = document.createElement('ol')
      ol.className = 'plein-node-shots'
      for (const s of shots.slice(0, 12)) {
        const li = document.createElement('li')
        const no = document.createElement('span')
        no.textContent = String(s.no).padStart(2, '0')
        const size = document.createElement('span')
        size.textContent = s.shotSize
        const desc = document.createElement('span')
        desc.textContent = s.description
        li.append(no, size, desc)
        ol.appendChild(li)
      }
      const more = document.createElement('div')
      more.className = 'plein-node-muted'
      more.textContent = `${shots.length} 个镜头 · ${shotSeconds(shots.reduce((t, s) => t + s.duration, 0))} 秒 · 双击查看镜头`
      card.body.replaceChildren(ol, more)
      card.body.classList.add('is-text')
    } else if (key) {
      const text = String(el.params?.[key] ?? '')
      this.renderText(card.body, text || '双击写下文本，连到下游节点', el.id)
      card.body.classList.add('is-text')
      card.body.classList.toggle('is-hint', !text)
    } else if (active) {
      this.renderRunning(card, el)
    } else if (run?.status === 'failed') {
      this.renderFailed(card, el, run)
    } else if (!cur && list.length) {
      const pending = document.createElement('div')
      pending.className = 'plein-node-empty'
      const hint = document.createElement('p')
      hint.textContent = `${list.length} 个候选待采用，当前没有生效的结果`
      const review = button('plein-node-action', '查看待采用候选', {
        text: '查看候选',
      })
      for (const event of ['pointerdown', 'pointerup', 'dblclick'])
        review.addEventListener(event, (e) => e.stopPropagation())
      review.addEventListener('click', (e) => {
        e.stopPropagation()
        useCanvas.getState().view({
          kind: 'result',
          nodeId: el.id,
          resultId: list[0]!.id,
          name: el.name ?? '候选审片',
        })
      })
      pending.append(hint, review)
      card.body.replaceChildren(pending)
      card.body.classList.add('is-hint')
    } else if (v?.type === 'text') {
      this.renderText(card.body, v.text, el.id)
      card.body.classList.add('is-text')
    } else if (v?.type === 'json') {
      card.body.textContent = JSON.stringify(v.value, null, 2)
      card.body.classList.add('is-text')
    } else if (v) {
      // 图片、视频封面、音频波形由 GPU 画；视频右下角标一个播放提示
      card.body.replaceChildren()
      if (v.type === 'video') {
        const tag = document.createElement('span')
        tag.className = 'ui-badge'
        tag.append(iconElement('play', 12), editHint ?? '双击播放')
        card.body.appendChild(tag)
        if (editHint) {
          const label = el.nodeType === SEQUENCE_TYPE ? '播放成片' : '播放样片'
          const play = button('plein-node-action ui-badge', label, { text: label })
          play.prepend(iconElement('play', 14))
          // 独立控件不进入画布的节点激活、选择或拖动路径。
          for (const event of ['pointerdown', 'pointerup', 'dblclick'])
            play.addEventListener(event, (e) => e.stopPropagation())
          play.addEventListener('click', (e) => {
            e.stopPropagation()
            this.actions.play(el.id)
          })
          card.body.appendChild(play)
        }
      }
      card.body.classList.add('is-media')
    } else {
      // 已经写了提示词就不再推荐预设
      const written = pk ? String(el.params?.[pk] ?? '').trim() : ''
      this.renderEmpty(card, el, kind, written ? [] : presetsFor(catalog?.prompts ?? [], info))
    }
    // 运行浮层只在运行中保留，其他状态清掉引用，下次运行重新建
    if (!card.body.classList.contains('is-running')) card.live = undefined
  }

  /** 空节点：中央类型图标，下面列几个可直接套用的预设 */
  private renderEmpty(card: Card, el: CanvasElement, kind: string, presets: PromptPreset[]) {
    const center = document.createElement('div')
    center.className = 'plein-node-empty'
    const icon = document.createElement('span')
    icon.className = 'plein-node-empty-icon'
    icon.appendChild(iconElement(glyphOf(el, kind), 24))
    center.appendChild(icon)
    if (el.nodeType === SEQUENCE_TYPE || el.nodeType === ANIMATIC_TYPE) {
      const hint = document.createElement('span')
      hint.className = 'plein-node-muted'
      hint.textContent = el.nodeType === SEQUENCE_TYPE ? '双击编辑序列' : '双击编辑节奏样片'
      center.appendChild(hint)
    }
    if (el.nodeType === MOTION_TYPE) {
      const hint = document.createElement('span')
      hint.className = 'plein-node-muted'
      hint.textContent = '双击选择模板、编辑文案与动效'
      center.appendChild(hint)
    }
    if (el.nodeType === STAGE_TYPE) {
      const hint = document.createElement('span')
      hint.className = 'plein-node-muted'
      hint.textContent = '双击摆人物和机位，截一张构图'
      center.appendChild(hint)
    }
    const room = card.h >= 150 && card.w >= 160
    if (room && presets.length) {
      const tries = document.createElement('div')
      tries.className = 'plein-node-tries'
      const label = document.createElement('span')
      label.className = 'plein-node-tries-label'
      label.textContent = '示例'
      tries.appendChild(label)
      for (const p of presets.slice(0, card.h >= 220 ? 3 : 2)) {
        const b = button('plein-node-try', p.description ?? p.title, { text: p.title })
        b.addEventListener('click', (e) => {
          e.stopPropagation()
          this.actions.applyPreset(el.id, p)
        })
        tries.appendChild(b)
      }
      center.appendChild(tries)
    }
    card.body.replaceChildren(center)
    card.body.classList.add('is-empty')
  }

  /**
   * 运行中：转圈、当前在做什么（平台排队、生成 42%、3 秒后重试）、调用的平台、
   * 四步进度（提交 → 排队 → 生成 → 保存）、已用时长和取消。
   */
  private renderRunning(card: Card, el: CanvasElement) {
    card.body.classList.add('is-running')
    if (!card.live || card.live.box.parentNode !== card.body) {
      const box = document.createElement('div')
      box.className = 'plein-node-running'
      const spin = document.createElement('span')
      spin.className = 'ui-spinner'
      const label = document.createElement('span')
      label.className = 'plein-node-run-label'
      const detail = document.createElement('span')
      detail.className = 'plein-node-run-detail'
      const steps = document.createElement('ol')
      steps.className = 'plein-node-steps'
      for (const name of RUN_STEPS) {
        const li = document.createElement('li')
        li.title = name
        steps.appendChild(li)
      }
      const foot = document.createElement('span')
      foot.className = 'plein-node-run-foot'
      const time = document.createElement('span')
      time.className = 'plein-node-run-time'
      const cancel = button('plein-node-action', '取消生成', { text: '取消' })
      cancel.addEventListener('click', (e) => {
        e.stopPropagation()
        this.actions.cancel(el.id, cancel.dataset.runId)
      })
      foot.append(time, cancel)
      box.append(spin, label, detail, steps, foot)
      card.body.replaceChildren(box)
      card.live = { box, label, detail, steps, time, cancel, nodeId: el.id }
    }
    // 卡片太矮时只留转圈、标签和取消
    card.live.box.dataset.compact = String(card.h < 150 || card.w < 160)
    if (el.run) this.updateLive(card, el.run)
  }

  private updateLive(card: Card, run: NonNullable<CanvasElement['run']>) {
    const live = card.live!
    const view = describeActive(run, Date.now())
    const canceling = useCancelRequests
      .getState()
      .pending.has(cancelRequestKey(this.actions.canvasId, live.nodeId, run.id))
    live.cancel.dataset.runId = run.id
    live.cancel.disabled = canceling
    live.cancel.setAttribute('aria-busy', String(canceling))
    live.cancel.textContent = canceling ? '正在停止…' : '取消'
    live.cancel.title = canceling ? '正在停止任务…' : '取消生成'
    live.box.dataset.phase = run.status === 'queued' ? 'local' : (run.phase ?? 'generating')
    const label = canceling ? '正在停止任务…' : view.label
    if (live.label.textContent !== label) live.label.textContent = label
    const detail = [view.detail, view.notice].filter(Boolean).join(' · ')
    if (live.detail.textContent !== detail) {
      live.detail.textContent = detail
      live.detail.title = detail
    }
    live.steps.hidden = view.step === undefined
    live.steps.childNodes.forEach((li, i) => {
      const state =
        view.step === undefined ? '' : i < view.step ? 'done' : i === view.step ? 'now' : ''
      ;(li as HTMLElement).dataset.state = state
    })
    const time = [
      view.elapsed !== undefined && clock(view.elapsed),
      run.attempt && run.attempt > 1 && `第 ${run.attempt} 次`,
    ]
      .filter(Boolean)
      .join(' · ')
    if (live.time.textContent !== time) live.time.textContent = time
  }

  /** 失败：一句人话的原因，平台原话在下面；密钥、余额问题给“去设置” */
  private renderFailed(card: Card, el: CanvasElement, run: NonNullable<CanvasElement['run']>) {
    const submitting = useRunRequests
      .getState()
      .pending.has(runRequestKey(this.actions.canvasId, el.id))
    const view = describeFailure(run)
    const box = document.createElement('div')
    box.className = 'plein-node-failed'
    const icon = document.createElement('span')
    icon.className = 'plein-node-failed-icon'
    icon.appendChild(iconElement('warning', 16))
    const title = document.createElement('strong')
    title.textContent = view.title
    box.append(icon, title)
    if (view.detail) {
      const detail = document.createElement('span')
      detail.textContent = view.detail
      detail.title = view.detail
      box.appendChild(detail)
    }
    const actions = document.createElement('span')
    actions.className = 'plein-node-failed-actions'
    const recovery = ['submit_unknown', 'fetch_failed', 'input_changed'].includes(
      run.errorCode ?? '',
    )
    const retry = button('plein-node-action', recovery ? '查看任务' : '重试', {
      text: recovery ? '查看任务' : '重试',
    })
    retry.disabled = submitting
    retry.setAttribute('aria-busy', String(submitting))
    if (submitting) {
      retry.textContent = '正在提交…'
      const waiting = document.createElement('span')
      waiting.className = 'plein-node-muted'
      waiting.setAttribute('role', 'status')
      waiting.textContent = '正在提交重试…'
      box.appendChild(waiting)
    }
    retry.addEventListener('click', (e) => {
      e.stopPropagation()
      this.engine.selection.set([el.id])
      if (recovery) useCanvas.getState().toggleTasks(true)
      else this.actions.run(el.id, { retryOf: run.id })
    })
    actions.appendChild(retry)
    if (view.settings) {
      const fix = button('plein-node-action', '打开模型平台设置', { text: '去设置' })
      fix.addEventListener('click', (e) => {
        e.stopPropagation()
        openProviderSettings()
      })
      actions.appendChild(fix)
    }
    box.appendChild(actions)
    card.body.replaceChildren(box)
    card.body.classList.add('is-failed')
  }
}

/** 主输出端口的结果（卡片只展示和切换它） */
function cardOutput(el: CanvasElement) {
  const port = el.ports?.outputs[0]?.id
  const results = el.results ?? []
  const list = port === undefined ? results : results.filter((r) => r.port === port)
  const cur = primaryResult(el)
  const index = cur ? list.findIndex((r) => r.id === cur.id) : -1
  return { el, list, cur, index }
}

/** 角色卡的档案行：时期名一排小标签，后面是服饰和表情的数量 */
function profileRow(el: CanvasElement): HTMLElement[] {
  if (el.nodeType !== 'plein/character') return []
  const profile = profileOf(el.params?.profile)
  if (profileEmpty(profile)) return []
  const row = document.createElement('div')
  row.className = 'plein-node-profile'
  for (const p of profile.periods.slice(0, 4)) {
    const chip = document.createElement('span')
    chip.className = 'plein-node-chip'
    chip.append(iconElement('period', 12), p.name)
    row.appendChild(chip)
  }
  const size = profileSize(profile)
  const rest = [
    size.outfits && `${size.outfits} 服饰`,
    size.expressions && `${size.expressions} 表情`,
  ].filter(Boolean)
  if (rest.length) {
    const meta = document.createElement('span')
    meta.className = 'plein-node-muted'
    meta.textContent = rest.join(' · ')
    row.appendChild(meta)
  }
  return [row]
}
