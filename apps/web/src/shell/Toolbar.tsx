import { composingKey } from '@plein/canvas-core/keyboard'
import { useEngineVersion } from '../canvas/hooks'
import type { Engine, Tool } from '@plein/canvas-core'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { visibleFiles } from '../canvas/dropped'
import { useCanvas } from '../stores/canvas'
import { Button as Action } from '../ui/Button'
import { Icon, type IconName } from '../ui/icons'
import { shortcut } from '../ui/keys'
import { MENU_H, MENU_W } from '../ui/layout'
import { Popover } from '../ui/Popover'
import { AnimatePresence } from '../ui/motion'
import { useDismiss } from '../ui/useDismiss'
import { AddMenu } from './AddMenu'
import { Minimap } from './Minimap'
import { FrameIndex } from './FrameIndex'

function Button(props: {
  label: string
  hint?: string
  active?: boolean
  disabled?: boolean
  expanded?: boolean
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void
  children: ReactNode
  className?: string
}) {
  return (
    <Action
      title={props.hint ? `${props.label}（${props.hint}）` : props.label}
      aria-label={props.label}
      aria-pressed={props.active}
      aria-expanded={props.expanded}
      disabled={props.disabled}
      onClick={props.onClick}
      variant="toolbar"
      className={props.className ?? ''}
    >
      {props.children}
    </Action>
  )
}

const Divider = () => <div className="ui-bar-sep" />

const TOOLS: Array<{ tool: Tool; label: string; hint: string; icon: IconName }> = [
  { tool: 'select', label: '移动', hint: 'V', icon: 'cursor' },
  { tool: 'hand', label: '抓手', hint: 'H', icon: 'hand' },
]

/** 点击直接切换移动与抓手，图标显示当前工具。 */
function ToolToggle({ engine, tool }: { engine: Engine; tool: Tool }) {
  const current = TOOLS.find((t) => t.tool === tool) ?? TOOLS[0]!
  const next = TOOLS[tool === 'hand' ? 0 : 1]!
  return (
    <Button
      label="工具"
      hint={`当前：${current.label}；点击切换为${next.label}；V 移动 / H 抓手`}
      active={tool === 'hand'}
      onClick={() => engine.setTool(next.tool)}
    >
      <Icon name={current.icon} />
    </Button>
  )
}

/** 添加节点：实心的“+”，菜单在按钮上方弹出，新元素落在视口中央 */
function NodeMenu({ engine, canImport }: { engine: Engine; canImport: boolean }) {
  useEngineVersion(engine)
  const readOnly = engine.doc.readOnly
  const [open, setOpen] = useState(false)
  const ref = useDismiss(() => setOpen(false), { active: open })
  useEffect(() => {
    if (readOnly) setOpen(false)
  }, [readOnly])
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={readOnly ? '只读画布不能添加节点' : '添加节点（Tab）'}
        disabled={readOnly}
        aria-label="添加节点"
        aria-expanded={open}
        onClick={() => {
          if (!engine.doc.readOnly) setOpen(!open)
        }}
        className="plein-add-btn"
      >
        <Icon name="plus" size={20} />
      </button>
      <AnimatePresence>
        {open && !readOnly && (
          <AddMenu
            side="above"
            engine={engine}
            canImport={canImport}
            at={() => {
              const c = engine.camera.viewRect
              return { x: c.x + c.w / 2, y: c.y + c.h / 2 }
            }}
            onClose={() => setOpen(false)}
            className="absolute bottom-12 -left-1"
            style={{ width: MENU_W.md, maxHeight: `min(${MENU_H}px, calc(100vh - 120px))` }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}

/** 底部中间：创作入口——添加节点、工具、上传、生成历史 */
export function Toolbar({ canImport }: { canImport: boolean }) {
  const engine = useCanvas((s) => s.engine)
  const tool = useCanvas((s) => s.tool)
  const history = useCanvas((s) => s.history)
  const readOnly = useCanvas((s) => !!s.engine?.doc.readOnly)
  const fileRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)
  // 右键菜单、添加菜单里的“上传”借用这里的文件选择框
  useEffect(() => {
    const pick = () => fileRef.current?.click()
    const pickFolder = () => folderRef.current?.click()
    window.addEventListener('plein:import-pick', pick)
    window.addEventListener('plein:import-pick-folder', pickFolder)
    return () => {
      window.removeEventListener('plein:import-pick', pick)
      window.removeEventListener('plein:import-pick-folder', pickFolder)
    }
  }, [])
  const importPicked = (input: HTMLInputElement) => {
    const files = visibleFiles([...(input.files ?? [])])
    input.value = ''
    if (files.length) window.dispatchEvent(new CustomEvent('plein:import', { detail: files }))
  }
  if (!engine) return null

  return (
    <div className="ui-bar pointer-events-auto">
      <NodeMenu engine={engine} canImport={canImport} />
      <ToolToggle engine={engine} tool={tool} />
      {canImport && (
        <>
          <Button
            label="上传"
            hint={
              readOnly
                ? '只读画布不能添加素材'
                : '图片、视频、音频、Markdown、TXT、DOCX；也可以拖入或粘贴'
            }
            disabled={readOnly}
            onClick={() => fileRef.current?.click()}
          >
            <Icon name="upload" />
          </Button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            accept="image/*,video/*,audio/*,.md,.markdown,.txt,.docx"
            onChange={(e) => importPicked(e.target)}
          />
          {/* 选整个文件夹：子文件夹里的文件一起导入 */}
          <input
            ref={folderRef}
            type="file"
            hidden
            {...{ webkitdirectory: '' }}
            onChange={(e) => importPicked(e.target)}
          />
        </>
      )}
      <Divider />
      <Button
        label="生成历史"
        active={history}
        onClick={() => useCanvas.getState().toggleHistory()}
      >
        <Icon name="history" />
      </Button>
    </div>
  )
}

const ZOOM_PRESETS = [0.5, 1, 2]

/** 缩放下拉：可直接输入百分比，下面是放大、缩小、适应画布和几个常用倍数 */
function ZoomMenu({ engine, zoom }: { engine: Engine; zoom: number }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [draft, setDraft] = useState('')
  const percent = zoom * 100
  const percentage = String(percent < 1 ? Number(percent.toPrecision(2)) : Math.round(percent))
  const close = () => setAnchor(null)
  const act = (fn: () => void) => () => {
    fn()
    close()
  }
  return (
    <>
      <Button
        label="缩放选项"
        expanded={!!anchor}
        onClick={(e) => {
          setDraft(percentage)
          setAnchor(anchor ? null : e.currentTarget)
        }}
        className="min-w-14 text-xs tabular-nums"
      >
        {percentage}%
      </Button>
      <AnimatePresence>
        {anchor && (
          <Popover anchor={anchor} onClose={close} label="缩放" width={200}>
            <label className="ui-input flex items-center gap-1">
              <input
                // oxlint-disable-next-line jsx-a11y/no-autofocus -- 打开就能输入倍数
                autoFocus
                value={draft}
                inputMode="decimal"
                aria-label="缩放百分比"
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setDraft(e.target.value.replace(/[^\d.]/g, ''))}
                onKeyDown={(e) => {
                  // Esc 交给弹层关闭，其余按键不让画布快捷键响应
                  if (e.key === 'Escape') return
                  e.stopPropagation()
                  if (e.key !== 'Enter' || composingKey(e.nativeEvent)) return
                  const n = Number(draft)
                  if (n > 0) engine.zoomTo(n / 100)
                  close()
                }}
                className="min-w-0 flex-1 bg-transparent tabular-nums outline-none"
              />
              <span className="text-ink-subtle">%</span>
            </label>
            <div className="flex flex-col">
              <ZoomItem
                label="放大"
                hint={shortcut('mod+plus')}
                onClick={act(() => engine.zoomTo(zoom * 1.25))}
              />
              <ZoomItem
                label="缩小"
                hint={shortcut('mod+minus')}
                onClick={act(() => engine.zoomTo(zoom / 1.25))}
              />
              <ZoomItem
                label="适应画布"
                hint={shortcut('shift+1')}
                onClick={act(() => engine.zoomToFit())}
              />
              <div className="ui-sep" />
              {ZOOM_PRESETS.map((z) => (
                <ZoomItem
                  key={z}
                  label={`缩放至 ${z * 100}%`}
                  hint={z === 1 ? shortcut('mod+0') : undefined}
                  onClick={act(() => engine.zoomTo(z))}
                />
              ))}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}

function ZoomItem(props: { label: string; hint?: string; onClick(): void }) {
  return (
    <Action onClick={props.onClick} variant="menu" className="justify-between">
      <span>{props.label}</span>
      {props.hint && <span className="ui-kbd">{props.hint}</span>}
    </Action>
  )
}

/** 左下角：视图控制——撤销重做、整理画布、小地图、隐藏连线、缩放 */
export function ViewControls() {
  const engine = useCanvas((s) => s.engine)
  const zoom = useCanvas((s) => s.zoom)
  const canUndo = useCanvas((s) => s.canUndo)
  const canRedo = useCanvas((s) => s.canRedo)
  const readOnly = useCanvas((s) => !!s.engine?.doc.readOnly)
  const edgesHidden = useCanvas((s) => s.edgesHidden)
  const [minimap, setMinimap] = useState(false)
  const [viewMenu, setViewMenu] = useState<HTMLElement | null>(null)
  const [frameIndex, setFrameIndex] = useState<HTMLElement | null>(null)
  const [legend, setLegend] = useState<HTMLElement | null>(null)
  if (!engine) return null
  return (
    <div className="pointer-events-none flex flex-col items-start gap-2">
      <AnimatePresence>{minimap && <Minimap engine={engine} />}</AnimatePresence>
      <div className="ui-bar pointer-events-auto">
        <Button
          label="撤销"
          hint={shortcut('mod+z')}
          disabled={!canUndo}
          onClick={() => engine.undo()}
        >
          <Icon name="undo" />
        </Button>
        <Button
          label="重做"
          hint={shortcut('mod+shift+z')}
          disabled={!canRedo}
          onClick={() => engine.redo()}
        >
          <Icon name="redo" />
        </Button>
        <Divider />
        <ZoomMenu engine={engine} zoom={zoom} />
        <Button
          label="视图"
          hint="整理、小地图、分组导航、连线"
          expanded={!!viewMenu}
          onClick={(e) => setViewMenu(viewMenu ? null : e.currentTarget)}
        >
          <Icon name="sliders" />
        </Button>
      </div>
      <AnimatePresence>
        {viewMenu && (
          <Popover anchor={viewMenu} onClose={() => setViewMenu(null)} label="视图" width={220}>
            <div className="flex flex-col">
              <Action
                variant="menu"
                disabled={readOnly}
                onClick={() => {
                  setViewMenu(null)
                  if (!engine.arrange()) useCanvas.getState().notify('画布已经很整齐了')
                }}
              >
                <Icon name="arrange" />
                整理画布
              </Action>
              <Action
                variant="menu"
                aria-pressed={minimap}
                onClick={() => {
                  setMinimap(!minimap)
                  setViewMenu(null)
                }}
              >
                <Icon name="map" />
                {minimap ? '收起小地图' : '小地图'}
              </Action>
              <Action
                variant="menu"
                onClick={() => {
                  setFrameIndex(viewMenu)
                  setViewMenu(null)
                }}
              >
                <Icon name="frames" />
                分组导航
              </Action>
              <Action
                variant="menu"
                onClick={() => {
                  engine.setEdgesHidden(!edgesHidden)
                  setViewMenu(null)
                }}
              >
                <Icon name="edges" />
                {edgesHidden ? '显示全部连线' : '只显示选中节点的连线'}
              </Action>
              <Action
                variant="menu"
                onClick={() => {
                  setLegend(viewMenu)
                  setViewMenu(null)
                }}
              >
                <Icon name="info" />
                连线颜色说明
              </Action>
              <Action
                variant="menu"
                onClick={() => {
                  setViewMenu(null)
                  useCanvas.getState().toggleImpact(true)
                }}
              >
                <Icon name="layers" />
                查看影响
              </Action>
              <Action
                variant="menu"
                onClick={() => {
                  setViewMenu(null)
                  useCanvas.getState().toggleShortcuts(true)
                }}
              >
                <Icon name="keyboard" />
                快捷键
              </Action>
            </div>
          </Popover>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {frameIndex && (
          <Popover
            anchor={frameIndex}
            onClose={() => setFrameIndex(null)}
            label="分组导航"
            width={300}
          >
            <FrameIndex engine={engine} onNavigate={() => setFrameIndex(null)} />
          </Popover>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {legend && (
          <Popover
            anchor={legend}
            onClose={() => setLegend(null)}
            label="连线说明"
            width={MENU_W.lg}
          >
            <div className="space-y-3 p-3 text-xs">
              <div className="font-medium">颜色表示传递的数据</div>
              <div className="grid grid-cols-3 gap-3">
                {(['text', 'image', 'video', 'audio', 'json'] as const).map((type) => (
                  <span key={type} className="flex items-center gap-2">
                    <span className={`edge-legend-${type} h-2 w-2 rounded-full`} />
                    {
                      {
                        text: '文本',
                        image: '图片',
                        video: '视频',
                        audio: '音频',
                        json: '结构数据',
                      }[type]
                    }
                  </span>
                ))}
              </div>
              <div className="border-t border-line pt-3 space-y-2 text-ink-muted">
                <div className="flex items-center gap-2">
                  <span className="w-8 border-t border-current" />
                  实线：内容输入
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-8 border-t border-dashed border-current" />
                  虚线：参考素材
                </div>
                <p>悬停或选中节点可突出关联连线，箭头指向下游；流动的虚线表示下游正在生成。</p>
              </div>
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </div>
  )
}
