import { Layers, ElementCount } from './SidebarLayers'
import { Assets, AssetCount } from './SidebarAssets'
import { composingKey } from '@plein/canvas-core/keyboard'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {
  type PanelImperativeHandle,
  type PanelSize,
  Group,
  Panel,
  Separator,
} from 'react-resizable-panels'
import { useShallow } from 'zustand/react/shallow'
import { useCanvas } from '../stores/canvas'
import { SIDEBAR_WIDTH, type SidebarTab, useSidebar } from '../stores/sidebar'
import { SlidePill, SlideSwap } from '../ui/Slide'
import { createSidebarResizeController } from './sidebarResizeController'

const TABS: Array<{ id: SidebarTab; label: string }> = [
  { id: 'layers', label: '画布' },
  { id: 'assets', label: '资产' },
]

/**
 * 工作流左侧栏：浮在画布左侧的面板，项目 / 画布留在顶栏里不随它移动。
 * 「画布」页签按分组列出画布上的元素，点选即在画布上选中并定位；「资产」页签列出本项目的资产库条目。
 */
export function Sidebar({ open }: { open: boolean }) {
  const engine = useCanvas((s) => s.engine)
  const canvasId = useCanvas((s) => s.canvasId)
  const { tab, setTab } = useSidebar(useShallow((s) => ({ tab: s.tab, setTab: s.setTab })))
  const panelRef = useRef<PanelImperativeHandle>(null)
  const groupRef = useRef<HTMLDivElement | null>(null)
  // 资产库在服务端，本地演示没有
  const current = canvasId ? tab : 'layers'
  return (
    // 面板组是浮在画布左侧的浮层：面板装侧栏本体，分隔条在右边缘拖宽度，
    // 剩下的面板只是占位（不透明度与指针事件都让给下面的画布）。
    // 宽高交给 .plein-sidebar-group 定位，覆盖库的内联 100%，溢出走可见让收起动画滑出。
    <Group
      orientation="horizontal"
      className="plein-sidebar-group"
      elementRef={groupRef}
      style={{ width: 'auto', height: 'auto', overflow: 'visible' }}
    >
      <SidebarPanel panelRef={panelRef}>
        <aside
          aria-label="侧栏"
          aria-hidden={!open}
          inert={!open}
          data-open={open || undefined}
          className="plein-sidebar"
        >
          {/* 紧凑侧栏：外层内边距统一 12（--panel-pad-sm），与搜索、列表、页脚对齐 */}
          <div className="px-(--panel-pad-sm) pt-3 pb-1">
            <div role="tablist" aria-label="侧栏内容" className="ui-slide flex gap-1">
              <SlidePill variant="tab" />
              {TABS.filter((t) => canvasId || t.id === 'layers').map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={current === t.id}
                  onClick={() => setTab(t.id)}
                  className="plein-sidebar-tab"
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <SlideSwap
            index={TABS.findIndex((t) => t.id === current)}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            {current === 'layers' ? (
              engine ? (
                <Layers engine={engine} />
              ) : (
                <div className="flex-1" />
              )
            ) : (
              <Assets engine={engine} />
            )}
          </SlideSwap>
          {engine && (
            <footer className="flex h-10 flex-none items-center border-t border-line px-(--panel-pad-sm)">
              {current === 'assets' ? <AssetCount /> : <ElementCount engine={engine} />}
            </footer>
          )}
        </aside>
      </SidebarPanel>
      <ResizeHandle active={open} groupRef={groupRef} panelRef={panelRef} />
      {/* 占位面板：吞下侧栏之外的画布区域，仅参与布局，不做任何渲染 */}
      <Panel data-plein-sidebar-rest="" className="plein-sidebar-rest" />
    </Group>
  )
}

/** 主动拖动时按库的布局更新像素宽度；窗口变化时沿用当前宽度。 */
function SidebarPanel({
  children,
  panelRef,
}: {
  children: React.ReactNode
  panelRef: RefObject<PanelImperativeHandle | null>
}) {
  const initialWidth = useRef(useSidebar.getState().width).current
  const elementRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = elementRef.current
    if (!element) return
    const apply = (width: number) => element.style.setProperty('--sidebar-width', width + 'px')
    apply(useSidebar.getState().width)
    return useSidebar.subscribe((state, previous) => {
      if (state.width !== previous.width) apply(state.width)
    })
  }, [])
  const onResize = useCallback(
    (size: PanelSize) => {
      const width = Math.round(size.inPixels)
      if (width <= 0) return
      const state = useSidebar.getState()
      if (state.displayedWidth !== width) state.setDisplayedWidth(width)
      // CSS 优先恢复偏好；在下次拖动前让库的比例也对齐当前已显示的宽度。
      if (!document.documentElement.classList.contains('plein-resizing'))
        panelRef.current?.resize(width)
    },
    [panelRef],
  )
  return (
    <Panel
      elementRef={elementRef}
      data-plein-sidebar-panel=""
      minSize={SIDEBAR_WIDTH.min}
      maxSize={SIDEBAR_WIDTH.max}
      defaultSize={initialWidth}
      // 窗口缩放时保持像素宽度，不按比例漂移
      groupResizeBehavior="preserve-pixel-size"
      panelRef={panelRef}
      onResize={onResize}
      style={{ overflow: 'visible' }}
    >
      {children}
    </Panel>
  )
}

function ResizeHandle({
  active,
  groupRef,
  panelRef,
}: {
  active: boolean
  groupRef: RefObject<HTMLDivElement | null>
  panelRef: RefObject<PanelImperativeHandle | null>
}) {
  const setWidth = useSidebar((s) => s.setWidth)
  const [dragging, setDragging] = useState(false)
  const separatorRef = useRef<HTMLDivElement | null>(null)
  const controller = useMemo(
    () =>
      createSidebarResizeController({
        getWidth: () =>
          panelRef.current?.getSize().inPixels ?? useSidebar.getState().displayedWidth,
        setWidth,
        resize: (width) => panelRef.current?.resize(width),
        // 库在 panel 预览模式下取消不回滚布局：合成 pointercancel 让它结束拖拽，宽度由 cancel 恢复
        cancelLibraryDrag: (pointerId) =>
          groupRef.current?.dispatchEvent(
            new PointerEvent('pointercancel', { pointerId, bubbles: false }),
          ),
      }),
    [setWidth, groupRef, panelRef],
  )
  // 面板当前像素宽度：提交偏好以它为准（store 可能落后渲染一帧）
  const panelWidth = useCallback(() => {
    const px = panelRef.current?.getSize().inPixels
    return px && px > 0 ? Math.round(px) : useSidebar.getState().displayedWidth
  }, [panelRef])
  // endDrag 与取消监听互相引用：用 ref 固定 endDrag，监听器身份保持稳定可移除
  const endDragRef = useRef<(commit: boolean) => void>(() => {})
  const onDragBlur = useCallback(() => endDragRef.current(false), [])
  const onDragKey = useCallback(
    (e: KeyboardEvent) => {
      if (composingKey(e) || e.key !== 'Escape' || !controller.active) return
      e.preventDefault()
      e.stopPropagation()
      endDragRef.current(false)
    },
    [controller],
  )
  const endDrag = useCallback(
    (commit: boolean) => {
      if (!controller.active) return
      if (commit) controller.commit(panelWidth())
      else controller.cancel()
      document.documentElement.classList.remove('plein-resizing')
      window.removeEventListener('blur', onDragBlur)
      window.removeEventListener('keydown', onDragKey, true)
      setDragging(false)
    },
    [controller, panelWidth, onDragBlur, onDragKey],
  )
  endDragRef.current = endDrag
  // 库的热区（fine 10px / coarse 20px）比分隔条 DOM 宽：从热区其余位置按下时，
  // 分隔条上的 React onPointerDown 不会触发，拖拽开始统一以库的 data-separator=active 为准。
  const pointerIdRef = useRef<number | undefined>(undefined)
  const beginDrag = useCallback(
    (pointerId: number | undefined) => {
      if (!active || controller.active || pointerId === undefined) return
      controller.begin(pointerId)
      setDragging(true)
      document.documentElement.classList.add('plein-resizing')
      window.addEventListener('blur', onDragBlur)
      window.addEventListener('keydown', onDragKey, true)
    },
    [active, controller, onDragBlur, onDragKey],
  )
  useEffect(() => {
    const el = separatorRef.current
    if (!el) return
    const observer = new MutationObserver(() => {
      if (el.getAttribute('data-separator') === 'active') beginDrag(pointerIdRef.current)
      // 结束统一由下面的指针监听与 blur / Esc / 收起 / 卸载路径处理
    })
    observer.observe(el, { attributes: true, attributeFilter: ['data-separator'] })
    return () => observer.disconnect()
  }, [beginDrag])
  // 拖拽发起的 pointerId 在 window 捕获阶段记录：任何指针事件派发的第一站，
  // 先于库的事件处理与拖拽状态的同步渲染；拖拽进行中不覆盖（第二触点不换目标）
  useEffect(() => {
    const onWindowPointerDown = (e: PointerEvent) => {
      if (!controller.active) pointerIdRef.current = e.pointerId
    }
    window.addEventListener('pointerdown', onWindowPointerDown, true)
    return () => window.removeEventListener('pointerdown', onWindowPointerDown, true)
  }, [controller])
  // 指针起止都挂在面板组（捕获）：热区拖拽的按下/抬起不落在分隔条 DOM 上也能收口
  useEffect(() => {
    const group = groupRef.current
    if (!group) return
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      endDrag(true)
    }
    const onCancel = () => endDrag(false)
    group.addEventListener('pointerup', onPointerUp, true)
    group.addEventListener('pointercancel', onCancel, true)
    group.addEventListener('lostpointercapture', onCancel, true)
    return () => {
      group.removeEventListener('pointerup', onPointerUp, true)
      group.removeEventListener('pointercancel', onCancel, true)
      group.removeEventListener('lostpointercapture', onCancel, true)
    }
  }, [endDrag, groupRef])
  // 收起侧栏或卸载都可能发生在指针松开前：按取消处理，恢复原宽度
  useEffect(() => {
    if (!active) endDrag(false)
  }, [active, endDrag])
  useEffect(() => () => endDrag(false), [endDrag])

  // 方向键按像素微调：拦在库的 keydown（组宽 5% 步长）之前，保持旧的 8/40px 步长，并补上 Home/End 到边界
  useEffect(() => {
    const el = separatorRef.current
    if (!el) return
    const onKeydown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || composingKey(e)) return
      const key = e.key
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
      e.preventDefault()
      e.stopPropagation()
      controller.key(key, e.shiftKey)
    }
    el.addEventListener('keydown', onKeydown, true)
    return () => el.removeEventListener('keydown', onKeydown, true)
  }, [controller])

  return (
    <Separator
      elementRef={separatorRef}
      disabled={!active}
      aria-label="调整侧栏宽度"
      title="拖动调整宽度，双击恢复默认"
      data-dragging={dragging || undefined}
      onDoubleClickCapture={(e) => {
        // 库的双击恢复不写偏好：拦在库的捕获监听前自己处理，与旧行为一致（写回默认宽度的偏好）
        e.preventDefault()
        setWidth(SIDEBAR_WIDTH.default)
        panelRef.current?.resize(SIDEBAR_WIDTH.default)
      }}
      className="plein-sidebar-resize"
    />
  )
}
