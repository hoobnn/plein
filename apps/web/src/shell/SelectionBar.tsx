import { type Engine, union } from '@plein/canvas-core'
import { elementMedia } from '@plein/doc'
import { useMemo } from 'react'
import { useBatchDownload } from './useBatchDownload'
import { mediaOfElements } from '../features/library/canvas'
import { useDocVersion, useFollow, useSelectionVersion } from '../canvas/hooks'
import { fitCanvasToolbar } from '../canvas/floatingPanel'
import { LibraryAdd } from '../features/library/LibraryAdd'
import { type MediaTarget, MediaBatchTools } from './MediaTools'
import { useAgent } from '../features/agent/store'
import { useCanvas } from '../stores/canvas'
import { Button } from '../ui/Button'
import { Icon } from '../ui/icons'
import { withShortcut } from '../ui/keys'
import { saveAsTemplate } from '../features/templates/actions'

/** 节点标题在卡片外上方，工具条要让开它 */
const TITLE_H = 30

/** 选中 2 个及以上元素时浮在选区上方 */
export function SelectionBar({ remote }: { remote: boolean }) {
  const engine = useCanvas((s) => s.engine)
  if (!engine) return null
  return <SelectionBarHost engine={engine} remote={remote} />
}

/** 提示条从 --chrome-top（60px）开始，单行带操作时高 40px，下方留 12px。 */
const TOAST_CLEAR = 112

function selectionMedia(engine: Engine, remote: boolean) {
  const ids = engine.selection.values()
  const multi = ids.length >= 2 && !engine.doc.readOnly
  const elements = multi ? engine.doc.withDescendants(ids) : []
  const assets: Array<{ assetId: string; name: string }> = []
  const media: MediaTarget[] = []
  for (const el of elements) {
    const m = elementMedia(el)
    if (!m) continue
    assets.push({ assetId: m.assetId, name: el.name ?? `${el.kind}-${assets.length + 1}` })
    media.push({ elId: el.id, ...m })
  }
  return { ids, multi, assets, media, library: remote ? mediaOfElements(elements) : [] }
}

function SelectionBarHost({ engine, remote }: { engine: Engine; remote: boolean }) {
  const docVersion = useDocVersion(engine.doc)
  const selectionVersion = useSelectionVersion(engine)
  const { ids, multi, assets, media, library } = useMemo(
    () => selectionMedia(engine, remote),
    // 相机缩放由 useFollow 重新定位，不需要重新展开选中分组和计算素材。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine, remote, docVersion, selectionVersion],
  )
  const notify = useCanvas((s) => s.notify)
  // 顶栏下方的提示条显示期间，多选条不压到它下面
  const toastShown = useCanvas((s) => !!s.notice)
  const downloads = useBatchDownload(engine)
  const hasDownloads = downloads.running || downloads.remaining.length > 0
  const downloadControls = (
    <>
      {!multi && downloads.running && (
        <span role="status" className="ui-bar-text">
          正在读取（{Math.min(downloads.done + downloads.failed + 1, downloads.total)}/
          {downloads.total}）
        </span>
      )}
      {downloads.running && (
        <Button variant="toolbar" onClick={downloads.cancel}>
          取消下载
        </Button>
      )}
      {!downloads.running && downloads.remaining.length > 0 && (
        <>
          <span
            role="status"
            className="ui-bar-text"
            title={downloads.remaining.map((item) => item.name).join('、')}
          >
            {downloads.remaining.length} 个文件{downloads.cancelled ? '未下载' : '读取失败'}
          </span>
          <Button variant="toolbar" onClick={() => void downloads.start(downloads.remaining)}>
            {downloads.cancelled ? '继续下载' : '重试未下载'}（{downloads.remaining.length}）
          </Button>
        </>
      )}
    </>
  )
  const place = (): { top: number; right: number; maxWidth: number } | null => {
    if (!multi && hasDownloads) {
      return {
        ...fitCanvasToolbar(
          { x: window.innerWidth / 2, y: 0 },
          { width: ref.current?.offsetWidth ?? 320, height: ref.current?.offsetHeight ?? 40 },
          { width: window.innerWidth, ...engine.camera.insets },
          'center',
        ),
        top: 120,
      }
    }
    const box = union(ids.map((id) => engine.scene.rect(id)).filter((r) => !!r))
    if (!box) return null
    const tl = engine.worldToClient(box.x, box.y)
    const tr = engine.worldToClient(box.x + box.w, box.y)
    const fitted = fitCanvasToolbar(
      { x: (tl.x + tr.x) / 2, y: tl.y - TITLE_H },
      {
        width: ref.current?.offsetWidth ?? window.innerWidth,
        height: ref.current?.offsetHeight ?? 40,
      },
      { width: window.innerWidth, ...engine.camera.insets },
      'center',
    )
    return toastShown ? { ...fitted, top: Math.max(fitted.top, TOAST_CLEAR) } : fitted
  }
  const ref = useFollow<HTMLDivElement>(engine, place)
  const style = place()
  if (!style) return null
  if (!multi)
    return remote && hasDownloads ? (
      <div
        role="toolbar"
        aria-label="下载操作"
        ref={ref}
        style={style}
        className="ui-bar ui-bar-sm pointer-events-auto fixed z-20 w-max"
      >
        {downloadControls}
      </div>
    ) : null

  const arrange = () => {
    if (!engine.arrange(ids)) notify('所选元素已经很整齐了')
  }
  const download = () => {
    void downloads.start(assets)
  }
  // 模板以 Frame 为单位：先打组，再把这个组存下来
  const save = () => saveAsTemplate(engine, null, '我的模板')

  return (
    <div
      role="toolbar"
      ref={ref}
      aria-label="多选操作"
      style={style}
      className="ui-bar ui-bar-sm pointer-events-auto fixed z-20 w-max"
    >
      <span className="ui-bar-text">已选 {ids.length}</span>
      <div className="ui-bar-sep" />
      {remote && (
        <Button
          variant="toolbar"
          title="打开小满并附带所选元素"
          onClick={() => useAgent.getState().ask()}
        >
          <Icon name="wand" size={14} />
          让小满处理
        </Button>
      )}
      {remote && <div className="ui-bar-sep" />}
      <Button variant="toolbar" title="整理所选（按连线自动排布）" onClick={arrange}>
        <Icon name="arrange" size={14} />
        整理
      </Button>
      <Button
        variant="toolbar"
        title={withShortcut('打组', 'mod+g')}
        onClick={() => engine.groupSelection()}
      >
        <Icon name="group" size={14} />
        打组
      </Button>
      <Button
        variant="toolbar"
        title={`${withShortcut('复制一份', 'mod+d')}，所选元素之间的连线一起复制`}
        onClick={() => engine.duplicateSelection()}
      >
        <Icon name="copy" size={14} />
        复制一份
      </Button>
      {remote && <MediaBatchTools engine={engine} targets={media} />}
      {remote && (
        <Button
          variant="toolbar"
          disabled={assets.length === 0 || downloads.running}
          title={assets.length ? '下载所选元素的原文件' : '所选元素里没有图片、视频或音频'}
          onClick={download}
        >
          <Icon name="download" size={14} />
          {downloads.running
            ? `正在读取（${Math.min(downloads.done + downloads.failed + 1, downloads.total)}/${downloads.total}）`
            : `下载${assets.length ? `（${assets.length}）` : ''}`}
        </Button>
      )}
      {remote && downloadControls}
      {remote && <LibraryAdd media={library} variant="bar" />}
      {remote && (
        <Button variant="toolbar" title="打成一组并存为模板" onClick={() => void save()}>
          <Icon name="layers" size={14} />
          存为模板
        </Button>
      )}
    </div>
  )
}
