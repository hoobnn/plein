import type { Engine } from '@plein/canvas-core'
import { type CanvasElement, primaryResult, elementMedia, videoAssetOf } from '@plein/doc'
import { presetsFor } from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { useState } from 'react'
import { mediaOf, splitGrid } from '../canvas/grid'
import { useEngineVersion, useFollow } from '../canvas/hooks'
import { canvasBottomSpace, fitFloatingPanel } from '../canvas/floatingPanel'
import { beginImport } from '../canvas/importProgress'
import { importLocation, watchImportView } from '../canvas/importView'
import { revealImports } from '../canvas/import'
import { nodeRegistration, resultOf } from '../canvas/node-registry'
import {
  continueNodeFor,
  continueShot,
  playheadOf,
  type ContinuePoint,
} from '../canvas/continueShot'
import { formatTimecode, parseTimecode } from '../canvas/media'
import { deriveNode, focusGenerator } from '../canvas/presets'
import {
  beginContinueRequest,
  continueRequestKey,
  useContinueRequest,
} from '../features/generator/continueRequests'
import { regionEditNode, startRegionEdit } from '../canvas/regionEdit'
import { MaskEditor } from '../features/generator/MaskEditor'
import { type NoticeAction, useCanvas } from '../stores/canvas'
import { useCatalog } from '../stores/catalog'
import { Button, buttonStyles, mediaButton } from '../ui/Button'
import { Input } from '../ui/Input'
import { Icon } from '../ui/icons'
import { Popover } from '../ui/Popover'
import { AnimatePresence } from '../ui/motion'
import { SourceRestoreButton } from '../features/motion/SourceRestoreButton'
import { resultActionMedia, type ResultActionMedia } from './resultActionMedia'
import { LibraryAdd } from '../features/library/LibraryAdd'
import { MediaTools } from './MediaTools'
import { UploadMedia } from '../features/external-canvas/UploadMedia'
import { AssetDownloadButton } from './AssetDownloadButton'
import { requestElementRename } from '../canvas/rename'

const BAR_H = 40
const TOP_RESERVED = 64
const GAP = 12
const TITLE_H = 30

const GRIDS = [
  { rows: 2, cols: 2, label: '4 宫格' },
  { rows: 3, cols: 3, label: '9 宫格' },
  { rows: 4, cols: 4, label: '16 宫格' },
]

/** 能接图片输入的某类生成节点（同能力多个时取内置的） */
function nodeFor(catalog: Catalog | null, capability: string) {
  const list = (catalog?.nodes ?? []).filter(
    (n) => n.capability === capability && n.inputs.some((p) => p.type === 'image'),
  )
  return list.find((n) => n.type.startsWith('plein/')) ?? list[0]
}

/** 全屏查看：生成节点打开审片（能看候选），素材只看这一份 */
function viewMedia(el: CanvasElement, media: ResultActionMedia) {
  const name = el.name ?? (media.kind === 'image' ? '图片' : '视频')
  const result = el.kind === 'node' ? primaryResult(el) : undefined
  useCanvas
    .getState()
    .view(
      result ? { kind: 'result', nodeId: el.id, resultId: result.id, name } : { ...media, name },
    )
}

/**
 * 选中画布上的图片 / 视频素材时浮在它下方的工具条。
 * 生成节点不用它：同样的操作放在节点下方生成器的第一行（见 ResultActions）。
 */
export function ResultBar() {
  const engine = useCanvas((s) => s.engine)
  if (!engine) return null
  return <ResultBarHost engine={engine} />
}

function ResultBarHost({ engine }: { engine: Engine }) {
  useEngineVersion(engine)
  const catalog = useCatalog((s) => s.catalog)
  const canvasId = useCanvas((s) => s.canvasId)
  const ids = engine.selection.values()
  const el = ids.length === 1 ? engine.scene.get(ids[0]!) : undefined
  // 生成节点的结果操作在生成器里；锁定的节点和只读画布没有生成器，仍用浮动工具条
  const media = el && (el.kind !== 'node' || el.locked || engine.doc.readOnly) ? mediaOf(el) : null
  // 加工工具要覆盖音频，所以另算一份含音频的
  const resultValue = el?.kind === 'node' ? primaryResult(el)?.value : undefined
  const shownMedia = media
    ? {
        ...media,
        compositionSource:
          resultValue &&
          'assetId' in resultValue &&
          resultValue.assetId === media.assetId &&
          resultValue.type === media.kind
            ? resultValue.compositionSource
            : undefined,
      }
    : null
  const asset = el && (el.kind !== 'node' || el.locked) ? elementMedia(el) : null
  // 锁定 / 只读的节点没有生成器：登记了面板入口的（拉片清单）在结果条上给一个入口
  const analysisEntry =
    el?.kind === 'node' ? nodeRegistration(el.nodeType)?.result?.lockedEntry : undefined
  const analysis = !!analysisEntry && (engine.doc.readOnly || !!el?.locked)
  // 登记为空间参考的结果（构图截图）不提供再加工入口
  const { reference } = resultOf(el)
  const place = () => {
    const rect = el && engine.scene.rect(el.id)
    if (!rect) return null
    const tl = engine.worldToClient(rect.x, rect.y)
    const br = engine.worldToClient(rect.x + rect.w, rect.y + rect.h)
    const left = engine.camera.insets.left + 8
    const right = window.innerWidth - engine.camera.insets.right - 8
    const panel = fitFloatingPanel(
      (tl.x + br.x) / 2,
      ref.current?.offsetWidth ?? window.innerWidth,
      left,
      right,
    )
    const bottom = canvasBottomSpace(window.innerWidth, engine.camera.insets.left).generator
    const limit = window.innerHeight - bottom
    const maxHeight = Math.max(1, limit - TOP_RESERVED)
    const height = Math.min(ref.current?.offsetHeight ?? BAR_H, maxHeight)
    const below = br.y + GAP
    const above = tl.y - TITLE_H - GAP - height
    const preferred = below + height <= limit || above < TOP_RESERVED ? below : above
    return {
      left: panel.left,
      maxWidth: Math.max(1, right - left),
      top: Math.max(TOP_RESERVED, Math.min(preferred, limit - height)),
      maxHeight,
    }
  }
  const ref = useFollow<HTMLDivElement>(engine, place)
  const style = place()
  if (
    !el ||
    (!media && !asset && !analysis) ||
    !style ||
    // 只读画布仍要能看见拉片清单、源版本入口，以及下载和全屏查看，其余操作不展示
    (engine.doc.readOnly && !analysis && !media)
  )
    return null

  return (
    <div
      key={el.id}
      ref={ref}
      role="toolbar"
      aria-label="结果操作"
      style={style}
      className="ui-bar ui-bar-sm ui-scrollbar pointer-events-auto fixed z-20 w-max overflow-y-auto"
    >
      {!engine.doc.readOnly && (
        <Button
          variant="toolbar"
          title="修改名称并同步引用（F2）"
          onClick={() => void requestElementRename(engine, el.id)}
        >
          <Icon name="pencil" size={14} />
          重命名
        </Button>
      )}
      {analysis && analysisEntry && analysisEntry(el)}
      {engine.doc.readOnly ? (
        <>
          <SourceRestoreButton engine={engine} element={el} className="ui-bar-btn" />
          {media && (
            <>
              <AssetDownloadButton
                engine={engine}
                elementId={el.id}
                assetId={media.assetId}
                name={el.name ?? '素材'}
                className="ui-bar-btn"
              />
              <Button variant="toolbar" onClick={() => viewMedia(el, media)}>
                <Icon name="expand" size={14} />
                全屏查看
              </Button>
            </>
          )}
        </>
      ) : (
        media && (
          <ResultActions
            key={`actions:${media.assetId}`}
            engine={engine}
            el={el}
            media={shownMedia!}
            catalog={catalog}
            remote={!!canvasId}
            variant="bar"
          />
        )
      )}
      {!engine.doc.readOnly && !media && asset && canvasId && !reference && (
        // key 跟着素材走：换选一个素材时把已读的元信息和打开的表单一起丢掉
        <MediaTools
          key={`${el.id}:${asset.assetId}`}
          engine={engine}
          target={{ elId: el.id, ...asset }}
          label="媒体工具"
        />
      )}
    </div>
  )
}

/**
 * 对结果的操作：预设 = 在右侧派生一个连好、填好提示词的新节点，确认后再生成；
 * 生成视频；宫格切分在本地完成；下载、全屏查看。
 * bar 用在素材的浮动工具条里，inline 用在生成器第一行。
 */
export function ResultActions({
  engine,
  el,
  media,
  catalog,
  remote,
  variant,
}: {
  engine: Engine
  el: CanvasElement
  media: ResultActionMedia
  catalog: Catalog | null
  remote: boolean
  variant: 'bar' | 'inline'
}) {
  const [open, setOpen] = useState<{
    kind: 'presets' | 'grid' | 'continue'
    anchor: HTMLElement
  } | null>(null)
  const requestKey = continueRequestKey(engine, 'create', el.id, media.assetId)
  const continuation = useContinueRequest(requestKey)
  const { pending } = continuation
  const busy = !!pending
  const [masking, setMasking] = useState(false)
  // 构图截图是空间参考，不应把灰模当作普通成图去重绘、切宫格或直接生成视频
  const { reference: stage } = resultOf(el)
  const editNode = media.kind === 'image' && !stage ? regionEditNode(catalog) : undefined
  const [at, setAt] = useState<number | string>('')
  const { notify } = useCanvas.getState()
  const imageNode = nodeFor(catalog, 'image.generate')
  const videoNode = nodeFor(catalog, 'video.generate')
  const presets = imageNode
    ? presetsFor(catalog?.prompts ?? [], imageNode).filter((p) =>
        p.appliesTo?.includes('image.generate'),
      )
    : []
  const name = el.name ?? (media.kind === 'image' ? '图片' : '视频')
  const toggle =
    (kind: 'presets' | 'grid' | 'continue') => (e: React.MouseEvent<HTMLButtonElement>) => {
      if (kind === 'continue' && open?.kind !== kind) {
        setAt(playheadOf(el.id) ?? '')
      }
      setOpen(open?.kind === kind ? null : { kind, anchor: e.currentTarget })
    }
  const continueNode = media.kind === 'video' ? continueNodeFor(catalog, el) : undefined

  const runContinue = async (point: ContinuePoint) => {
    const request = beginContinueRequest(engine, requestKey)
    if (!request) return
    setOpen(null)
    const view = watchImportView(engine, request.signal)
    const current = () => request.current() && videoAssetOf(engine.doc.get(el.id)) === media.assetId
    try {
      const id = await continueShot(engine, catalog, el.id, point, {
        signal: request.signal,
        focus: false,
      })
      if (!current() || request.signal.aborted) return
      const unchanged = view.unchanged()
      if (unchanged) {
        revealImports(engine, [id])
        focusGenerator(engine, id)
      }
      notify(
        `已从${'last' in point ? '尾帧' : formatTimecode(point.at)}接出下一个镜头，写好提示词就能生成`,
        unchanged ? undefined : importLocation(engine, [id]),
      )
    } catch (err) {
      if (current()) notify(request.signal.aborted ? '已取消取帧' : (err as Error).message)
    } finally {
      view.dispose()
      request.finish()
    }
  }

  const split = async (rows: number, cols: number) => {
    setOpen(null)
    const batch = beginImport(engine, rows * cols)
    const view = watchImportView(engine, batch.signal)
    const notes: string[] = []
    let action: NoticeAction | undefined
    try {
      const frame = await splitGrid(
        engine,
        el.id,
        media.assetId,
        rows,
        cols,
        batch.progress,
        batch.signal,
      )
      if (frame) {
        if (view.unchanged()) revealImports(engine, [frame])
        else {
          notes.push(`已完成 ${rows * cols} 个镜头切分`)
          action = importLocation(engine, [frame])
        }
      }
    } catch (err) {
      if (!batch.signal.aborted) notes.push((err as Error).message)
    } finally {
      view.dispose()
      batch.finish(notes, action)
    }
  }

  // 浮动工具条里用工具条按钮；生成器第一行用 28 高的安静按钮，两处图标都是 14
  const icon = buttonStyles({ ...mediaButton[variant], iconOnly: true })
  const image = media.kind === 'image'
  return (
    <>
      {!stage && image && imageNode && presets.length > 0 && (
        <Button
          {...mediaButton[variant]}
          className="ui-btn-menu"
          aria-expanded={open?.kind === 'presets'}
          onClick={toggle('presets')}
          title="以这张图为参考，套用预设新建一个图片节点"
        >
          <Icon name="presets" size={14} />
          预设
          <Icon name="chevronDown" size={12} />
        </Button>
      )}
      {!stage && image && videoNode && (
        <Button
          {...mediaButton[variant]}
          title="以这张图为首帧，新建一个视频节点"
          onClick={() =>
            deriveNode(engine, catalog, el.id, videoNode.type, {
              name: `${name} · 视频`,
              params: { mode: 'image' },
            })
          }
        >
          <Icon name="video" size={14} />
          生成视频
        </Button>
      )}
      {editNode && remote && (
        <Button
          {...mediaButton[variant]}
          title="框选或涂抹要改的区域，只重画这块，其余保持原图"
          onClick={() => setMasking(true)}
        >
          <Icon name="regionEdit" size={14} />
          局部重绘
        </Button>
      )}
      {continueNode && remote && (
        <Button
          {...mediaButton[variant]}
          className="ui-btn-menu"
          aria-expanded={open?.kind === 'continue'}
          disabled={busy}
          ref={continuation.trigger}
          onClick={toggle('continue')}
          title="取这段视频的一帧作首帧，在右边接出下一个镜头"
        >
          <Icon name="continueShot" size={14} />
          {busy ? '取帧中…' : '续镜'}
          <Icon name="chevronDown" size={12} />
        </Button>
      )}
      {busy && (
        <Button
          {...mediaButton[variant]}
          disabled={pending.signal.aborted}
          onClick={(event) => continuation.cancel(event.currentTarget)}
        >
          {pending.signal.aborted ? '取消中…' : '取消取帧'}
        </Button>
      )}
      {!stage && image && remote && (
        <Button
          {...mediaButton[variant]}
          className="ui-btn-menu"
          aria-expanded={open?.kind === 'grid'}
          onClick={toggle('grid')}
          title="把宫格图切成单张图片"
        >
          <Icon name="gridSplit" size={14} />
          宫格切分
          <Icon name="chevronDown" size={12} />
        </Button>
      )}
      {!stage && remote && !engine.doc.readOnly && (
        <MediaTools
          key={`${el.id}:${media.assetId}`}
          engine={engine}
          target={{ elId: el.id, ...media }}
          variant={variant}
          label="媒体工具"
        />
      )}
      {!stage && remote && (
        <SourceRestoreButton
          engine={engine}
          element={el}
          className={buttonStyles(mediaButton[variant])}
        />
      )}
      {!stage && remote && <LibraryAdd media={[resultActionMedia(el, media)]} variant={variant} />}
      {!stage && (remote || (image && (imageNode || videoNode)) || continueNode || editNode) && (
        <span aria-hidden="true" className="ui-bar-sep" />
      )}
      {!stage && remote && !engine.doc.readOnly && (
        <UploadMedia assetId={media.assetId} name={name} className={icon} />
      )}
      <AssetDownloadButton
        engine={engine}
        elementId={el.id}
        assetId={media.assetId}
        name={name}
        className={icon}
        iconOnly
      />
      <Button
        {...mediaButton[variant]}
        iconOnly
        aria-label="全屏查看"
        title="全屏查看"
        onClick={() => viewMedia(el, media)}
      >
        <Icon name="expand" size={14} />
      </Button>

      <AnimatePresence>
        {open?.kind === 'presets' && imageNode && (
          <Popover anchor={open.anchor} onClose={() => setOpen(null)} label="预设" width={280}>
            <div className="flex flex-col">
              <div className="ui-menu-label">以这张图为参考新建</div>
              {presets.map((p) => (
                <Button
                  key={p.id}
                  variant="menu"
                  onClick={() => {
                    setOpen(null)
                    deriveNode(engine, catalog, el.id, imageNode.type, { preset: p })
                  }}
                >
                  <span className="ui-menu-text">
                    <span>{p.title}</span>
                    {p.description && <span className="ui-menu-desc">{p.description}</span>}
                  </span>
                </Button>
              ))}
            </div>
          </Popover>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {masking && (
          <MaskEditor
            assetId={media.assetId}
            name={name}
            onClose={() => setMasking(false)}
            onSave={(mask) => {
              setMasking(false)
              const id = startRegionEdit(engine, catalog, el.id, mask, name)
              if (id) notify('区域已选定，输入修改要求后生成')
            }}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {open?.kind === 'continue' && (
          <Popover anchor={open.anchor} onClose={() => setOpen(null)} label="续镜" width={260}>
            <div className="ui-menu-label">取一帧作下一个镜头的首帧</div>
            <Button variant="menu" onClick={() => void runContinue({ last: true })}>
              <span className="ui-menu-text">
                <span>从尾帧续</span>
                <span className="ui-menu-desc">动作和画面接得最顺</span>
              </span>
            </Button>
            <form
              className="flex items-end gap-2 px-2 pt-1 pb-1"
              onSubmit={(e) => {
                e.preventDefault()
                const t = typeof at === 'number' ? at : parseTimecode(at)
                if (t === null) return notify('时间格式无效，示例：3.5 或 0:03.5')
                void runContinue({ at: t })
              }}
            >
              <label className="ui-field min-w-0 flex-1">
                <span className="ui-label">从第几秒续</span>
                <Input
                  value={typeof at === 'number' ? formatTimecode(at, 3) : at}
                  placeholder="播放到想要的画面再点续镜"
                  onChange={(e) => setAt(e.target.value)}
                />
              </label>
              <Button type="submit" size="sm" disabled={typeof at === 'string' && !at.trim()}>
                续
              </Button>
            </form>
          </Popover>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {open?.kind === 'grid' && (
          <Popover anchor={open.anchor} onClose={() => setOpen(null)} label="宫格切分" width={200}>
            <div className="flex flex-col">
              {GRIDS.map((g) => (
                <Button
                  key={g.label}
                  variant="menu"
                  className="justify-between"
                  onClick={() => void split(g.rows, g.cols)}
                >
                  {g.label}
                  <span className="ui-kbd">
                    {g.rows}×{g.cols}
                  </span>
                </Button>
              ))}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}
