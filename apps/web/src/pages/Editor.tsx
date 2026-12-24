import { isEditableTarget } from '@plein/canvas-core'
import { composingKey } from '@plein/canvas-core/keyboard'
import { useQuery } from '@tanstack/react-query'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { api } from '../api/client'
import { EditorPanels } from './EditorPanels'
import { queryKeys } from '../api/query'
import { type CanvasSource, CanvasView } from '../canvas/CanvasView'
import { placeStartNode } from '../canvas/start'
import { watchStartNode } from '../canvas/startQueue'
import { CanvasMenus } from '../shell/CanvasMenus'
import { CanvasStart } from '../shell/CanvasStart'
import { ShortcutHint } from '../shell/ShortcutHint'
import { AgentCursor } from '../features/agent/AgentCursor'
import { useAgent } from '../features/agent/store'
import { CommandPalette } from '../shell/CommandPalette'
import { ArrangeToast } from '../shell/ArrangeToast'
import { goStage, type StudioTab, useStudio } from '../features/studio/store'
import { Studio } from '../features/studio/Studio'
import { FrameBar } from '../shell/FrameBar'
import { Generator } from '../features/generator/Generator'
import { History } from '../shell/History'
import { ProjectSwitcher } from '../features/projects/ProjectSwitcher'
import { CanvasInfo } from '../features/projects/CanvasInfo'
import { ResultBar } from '../shell/ResultBar'
import { Viewer } from '../shell/Viewer'
import { SelectionBar } from '../shell/SelectionBar'
import { Shortcuts } from '../shell/Shortcuts'
import { Sidebar } from '../shell/Sidebar'
import { StageEditor } from '../features/stage/StageEditor'
import { ShotAnalysisEditor } from '../features/shot-analysis/ShotAnalysisEditor'
import { AiAnalysisEditor } from '../features/ai-shot-analysis/AiAnalysisEditor'
import { ScriptEditor } from '../features/script/ScriptEditor'
import { MotionEditor } from '../features/motion/MotionEditor'
import { Tasks } from '../features/runs/Tasks'
import { ImpactPanel } from '../features/runs/ImpactPanel'
import { Toolbar, ViewControls } from '../shell/Toolbar'
import { Button } from '../ui/Button'
import { Brand, isPlainClick } from '../ui/Brand'
import { Icon } from '../ui/icons'
import { MOD, withShortcut } from '../ui/keys'
import { SlidePill } from '../ui/Slide'
import { EditorActions } from '../shell/EditorActions'
import { useCatalog } from '../stores/catalog'
import { useLibrary } from '../features/library/store'
import { SyncDot } from '../shell/SyncDot'
import { rememberedMode, switchMode, useCanvas } from '../stores/canvas'
import { isScriptDocument } from '@plein/doc'
import { STORYBOARD_TYPE } from '@plein/nodes'
import { TasksButton } from '../features/runs/TasksButton'
import { hasStartNode } from '../canvas/startQueue'
import { useSidebar } from '../stores/sidebar'
import { useTemplates } from '../features/templates/store'
import { leaveBlocked, navigate } from '../router'
import { AnimatePresence } from '../ui/motion'
import { zoomView } from '../ui/viewTransition'
import { Toast } from '../ui/Toast'
import { CHROME_BAR, CHROME_INSET, minWidth, panelFootprint } from '../ui/layout'
import { useShallow } from 'zustand/react/shallow'
import { useLeaveGuard } from '../shell/useLeaveGuard'
import { useWindowKeyDown } from '../ui/useWindowKeyDown'

export function Editor({
  source,
  onOpenSettings,
}: {
  source: CanvasSource
  onOpenSettings(): void
}) {
  // 只取用到的字段：整个 store 会随相机缩放、选中等频繁更新，不能让整页跟着重渲染
  const { sync, importing, notice, noticeAction, mode } = useCanvas(
    useShallow((s) => ({
      sync: s.sync,
      importing: s.importing,
      notice: s.notice,
      noticeAction: s.noticeAction,
      mode: s.mode,
    })),
  )
  const canvasId = source.kind === 'remote' ? source.canvasId : null
  const canvasQuery = useQuery({
    queryKey: queryKeys.canvas(canvasId ?? ''),
    queryFn: () => api.canvas(canvasId!),
    enabled: !!canvasId,
  })
  const canvas = canvasQuery.data ?? null

  useOpeningMode(canvasId)
  const engine = useCanvas((s) => s.engine)
  const catalog = useCatalog((s) => s.catalog)
  // 本机独有、服务端和本机缓存都没确认的改动：离开前要问一次
  const localEdits = useCanvas((s) => s.localEdits)
  useLeaveGuard(source.kind === 'remote' && localEdits, canvas?.title)
  useEffect(() => {
    if (!engine || !catalog || !canvasId) return
    const place = () => {
      const current = useCanvas.getState()
      if (current.engine === engine && current.canvasId === canvasId && !engine.doc.readOnly)
        placeStartNode(engine, catalog, canvasId)
    }
    place()
    return watchStartNode(canvasId, place)
  }, [engine, catalog, canvasId])

  useEffect(() => {
    if (!canvasId) return
    void useCatalog.getState().load()
    void useTemplates.getState().load()
    void useLibrary.getState().load()
  }, [canvasId])
  // 资产库的「本项目」与新建条目的默认归属跟着当前画布走
  useEffect(() => {
    useLibrary.getState().setProject(canvas?.projectId ?? null)
    return () => useLibrary.getState().setProject(null)
  }, [canvas?.projectId])

  const sidebarOpen = useSidebar((s) => s.open)
  const sidebarWidth = useSidebar((s) => s.displayedWidth)
  const assistantOpen = useAgent((s) => s.open)
  const tasksOpen = useCanvas((s) => s.tasks)
  const externalRightPanelWidth = assistantOpen
    ? panelFootprint('lg')
    : tasksOpen
      ? panelFootprint('md')
      : 0
  const rightPanelWidth = externalRightPanelWidth
  useLayoutEffect(() => {
    if (engine) engine.background = mode !== 'flow'
  }, [engine, mode])
  useWindowKeyDown((event) => {
    const page = /^Digit([1-6])$/.exec(event.code)?.[1]
    if (!page || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    if (!canvasId || isEditableTarget(event.target) || document.querySelector('[role=dialog]'))
      return
    event.preventDefault()
    openTab([...TABS.map((item) => item.tab), 'flow' as const][Number(page) - 1]!)
  })
  const [sidebarOverlay, setSidebarOverlay] = useState(false)
  const roomForPanels = usePanelSpace(sidebarWidth, rightPanelWidth)
  const sidebar =
    mode === 'flow' && sidebarOpen && (roomForPanels || (sidebarOverlay && !rightPanelWidth))
  const roomForHint = usePanelSpace(sidebar ? sidebarWidth : 0, rightPanelWidth, 240)
  useEffect(() => {
    if (rightPanelWidth) setSidebarOverlay(false)
  }, [rightPanelWidth])
  const toggleSidebar = useCallback(() => {
    if (!sidebar && !roomForPanels) {
      useAgent.getState().toggle(false)
      useCanvas.getState().toggleTasks(false)
    }
    setSidebarOverlay(!sidebar && !roomForPanels)
    useSidebar.getState().toggle(!sidebar)
  }, [sidebar, roomForPanels])
  // 侧栏浮在画布上：告诉相机左边被挡住多少，适应画布、定位时把内容放在右边的可见区域
  useLayoutEffect(() => {
    engine?.camera.setInsets({
      left: sidebar ? sidebarWidth + CHROME_INSET : 0,
      top: CHROME_BAR,
      bottom: CHROME_BAR,
    })
  }, [engine, sidebar, sidebarWidth])

  // 在其他页面增减过内容后，回到画布页时让全部内容入画；没有变化就停在上次看的位置。
  // 已选中目标时以定位为准
  const viewed = useRef('')
  useEffect(() => {
    if (!engine || mode !== 'flow') return
    const bounds = () => JSON.stringify(engine.contentBounds())
    if (bounds() !== viewed.current && !engine.selection.size) engine.zoomToFit()
    return () => {
      viewed.current = useCanvas.getState().engine === engine ? bounds() : ''
    }
  }, [engine, mode])

  // 右侧浮动面板共用可见区域，避免各自清理时覆盖另一面板的边距。
  useLayoutEffect(() => {
    if (!engine) return
    const desktop = window.matchMedia(minWidth('compact'))
    const sync = () => engine.camera.setInsets({ right: desktop.matches ? rightPanelWidth : 0 })
    sync()
    desktop.addEventListener('change', sync)
    return () => {
      desktop.removeEventListener('change', sync)
      engine.camera.setInsets({ right: 0 })
    }
  }, [engine, rightPanelWidth])

  return (
    <div className="app-stage relative h-full w-full">
      {/* 不在画布页时画布只在后台保持同步，不接受焦点和点击 */}
      <div className="contents" inert={mode !== 'flow'}>
        <CanvasView source={source} />
      </div>
      {canvasId && <Studio />}
      {/* 侧栏是浮在画布左侧的面板：开关只滑入滑出，顶栏和画布都不动 */}
      {mode === 'flow' && <Sidebar open={sidebar} />}
      <header className="app-titlebar app-viewbar pointer-events-none absolute inset-x-0 top-0 z-20 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-related p-block compact:grid-cols-[minmax(0,1fr)_auto_auto] lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        <div className="app-drag ui-bar pointer-events-auto max-w-full min-w-0 justify-self-start">
          {mode === 'flow' && (
            <>
              <SidebarToggle open={sidebar} onToggle={toggleSidebar} />
              <div className="ui-bar-sep" />
            </>
          )}
          <Brand
            compactOnMobile
            onClick={(e) => {
              if (!isPlainClick(e)) return
              e.preventDefault()
              // 还有没保存的改动：不走离开动画，直接交给离开保护询问
              if (leaveBlocked({ name: 'home' })) {
                navigate({ name: 'home' })
                return
              }
              const projectId = canvas?.projectId
              zoomView('leave', () => navigate({ name: 'home' }), {
                to: () =>
                  projectId
                    ? document.querySelector(
                        `[data-project="${CSS.escape(projectId)}"] .home-cover`,
                      )
                    : null,
              })
            }}
          />
          <span className="text-ink-subtle" aria-hidden="true">
            /
          </span>
          {canvas ? (
            <div className="editor-project flex min-w-0 items-center gap-tight">
              <ProjectSwitcher canvas={canvas} />
            </div>
          ) : source.kind === 'demo' ? (
            <span
              title={`演示（${source.count} 个元素）`}
              className="ui-bar-btn min-w-0 max-w-60 shrink font-medium text-ink"
            >
              <span className="truncate">{`演示（${source.count} 个元素）`}</span>
            </span>
          ) : null}
          {source.kind === 'remote' && <CanvasInfo query={canvasQuery} />}
          <SyncDot sync={sync} />
        </div>
        {canvasId && <ModeSwitch />}
        <div className="flex items-start gap-related justify-self-end">
          {canvasId && <TasksButton />}
          <EditorActions
            remote={source.kind === 'remote'}
            projectId={canvas?.projectId}
            canvasId={canvasId}
            onOpenSettings={onOpenSettings}
          />
        </div>
      </header>
      {mode === 'flow' && <EmptyHint hidden={!roomForHint} rightPanel={!!rightPanelWidth} />}
      <AnimatePresence>
        {(importing || notice) && (
          <Toast
            action={
              !importing &&
              noticeAction && (
                <Button
                  size="sm"
                  onClick={() => {
                    useCanvas.getState().notify(null)
                    noticeAction.run()
                  }}
                >
                  {noticeAction.label}
                </Button>
              )
            }
          >
            {importing ? `正在导入 ${importing.done}/${importing.total}…` : notice}
          </Toast>
        )}
      </AnimatePresence>
      {mode === 'flow' && (
        <>
          <Generator />
          <ResultBar />
          <FrameBar remote={source.kind === 'remote'} />
          <SelectionBar remote={source.kind === 'remote'} />
          <ArrangeToast />
          <CanvasMenus canImport={source.kind === 'remote'} />
          {/* 底栏从侧栏右边开始，跟侧栏同一条曲线滑动：视图工具条靠左，主工具条在可见画布里居中，空间不够时往右让 */}
          <footer
            className="plein-follow-sidebar plein-footer pointer-events-none absolute right-0 bottom-0 z-30 p-3"
            style={{ left: sidebar ? sidebarWidth + 12 : 0 }}
          >
            <div className="max-sm:hidden">
              <ViewControls />
            </div>
            <Toolbar canImport={source.kind === 'remote'} />
          </footer>
        </>
      )}
      <EditorPanels />
      <StageEditor />
      <ShotAnalysisEditor />
      <AiAnalysisEditor />
      <MotionEditor />
      <ScriptEditor />
      <Shortcuts />
      {mode === 'flow' && source.kind === 'remote' && <ShortcutHint />}
      <CommandPalette canvasId={canvasId} />
      <AgentCursor />
      <History />
      {source.kind === 'remote' && <Tasks />}
      {source.kind === 'remote' && <ImpactPanel />}
      <Viewer />
    </div>
  )
}

const SIDEBAR_KEY = 'mod+\\'

/** 两侧面板之间至少保留 320px 画布；临时隐藏不改写侧栏偏好。 */
function usePanelSpace(sidebarWidth: number, rightPanelWidth: number, canvasWidth = 320) {
  const media = useMemo(
    () =>
      window.matchMedia(
        `(min-width: ${sidebarWidth + CHROME_INSET + rightPanelWidth + canvasWidth}px)`,
      ),
    [sidebarWidth, rightPanelWidth, canvasWidth],
  )
  const subscribe = useCallback(
    (notify: () => void) => {
      media.addEventListener('change', notify)
      return () => media.removeEventListener('change', notify)
    },
    [media],
  )
  return useSyncExternalStore(subscribe, () => media.matches)
}

/** 侧栏开关：工作流左上工具条的第一个按钮，快捷键 ⌘\ */
function SidebarToggle({ open, onToggle }: { open: boolean; onToggle(): void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        composingKey(e) ||
        (e.code !== 'Backslash' && e.key !== '\\') ||
        !(e.metaKey || e.ctrlKey) ||
        e.shiftKey ||
        e.altKey
      )
        return
      if (useCanvas.getState().mode !== 'flow') return
      e.preventDefault()
      onToggle()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onToggle])
  const label = open ? '收起侧栏' : '展开侧栏'
  return (
    <Button
      onClick={onToggle}
      aria-label={label}
      title={withShortcut(label, SIDEBAR_KEY)}
      variant="toolbar"
    >
      <Icon name={open ? 'sidebarClose' : 'sidebarOpen'} />
    </Button>
  )
}

/** 空画布时在中央给一句上手提示，放下第一个元素后消失 */
function EmptyHint({ hidden, rightPanel }: { hidden: boolean; rightPanel: boolean }) {
  const engine = useCanvas((s) => s.engine)
  const empty = useSyncExternalStore(
    useCallback((notify) => engine?.doc.subscribe(notify) ?? (() => {}), [engine]),
    () => !!engine && engine.scene.children(null).length === 0,
  )
  const insets = useSyncExternalStore(
    useCallback((notify) => engine?.camera.onInsetsChange(notify) ?? (() => {}), [engine]),
    () => engine?.camera.insets ?? null,
  )
  // 手机上的右面板覆盖整张画布，不占相机边距，此时隐藏背景提示。
  if (!empty || hidden || (rightPanel && !insets?.right)) return null
  return (
    <div
      style={{ left: insets?.left ?? 0, right: insets?.right ?? 0 }}
      className="plein-canvas-empty pointer-events-none absolute inset-y-0"
    >
      <div className="plein-canvas-empty-content">
        {engine && <CanvasStart engine={engine} />}
        <div className="flex min-w-0 flex-col items-center gap-3 text-center">
          <p className="max-w-full text-sm text-ink-muted">
            <span className="ui-keycap">双击</span> 空白处或按{' '}
            <span className="ui-keycap">Tab</span> 添加节点
          </p>
          <p className="max-w-full break-words text-xs text-ink-subtle">
            也可以把图片、视频、音频拖进来 · {MOD} + 滚轮缩放 · 按 ? 查看快捷键
          </p>
        </div>
      </div>
    </div>
  )
}

/** 一条线从左到右就是做片子的顺序；每一步直接写着还有几个等你定 */
const TABS = [
  { tab: 'story', label: '故事' },
  { tab: 'subjects', label: '主体' },
  { tab: 'image', label: '画面' },
  { tab: 'video', label: '视频' },
  { tab: 'film', label: '成片' },
] as const

const openTab = (tab: StudioTab | 'flow') =>
  tab === 'image' || tab === 'video' ? goStage(tab) : switchMode(tab)

function ModeSwitch() {
  const mode = useCanvas((s) => s.mode)
  const stage = useStudio((s) => s.stage)
  const states = useStudio((s) => s.tabs)
  const now = mode === 'shots' ? stage : mode
  const item = (tab: StudioTab | 'flow', label: string) => {
    const state = tab === 'flow' ? undefined : states[tab]
    return (
      <Button
        key={tab}
        aria-label={label}
        aria-pressed={now === tab}
        title={typeof state === 'number' ? `${state} 个待确认` : undefined}
        onClick={() => openTab(tab)}
        variant="toolbar"
        className="px-block"
      >
        {label}
        {typeof state === 'number' ? (
          <span className="mode-count">{state}</span>
        ) : state === 'busy' ? (
          <span className="ui-spinner size-3" />
        ) : (
          state === 'done' && <Icon name="check" size={12} />
        )}
      </Button>
    )
  }
  return (
    <nav
      aria-label="创作步骤"
      className="ui-bar ui-slide pointer-events-auto flex-none flex-nowrap mode-switch"
    >
      <SlidePill />
      {TABS.map((one) => item(one.tab, one.label))}
      <div className="ui-bar-sep" />
      {item('flow', '画布')}
    </nav>
  )
}

/**
 * 打开画布时决定先看哪一页：回到上次停留的页面；第一次打开时，
 * 有镜头看镜头，只有剧本或什么都没有看故事，其余是自由创作的画布。
 */
function useOpeningMode(canvasId: string | null) {
  const engine = useCanvas((s) => s.engine)
  const sync = useCanvas((s) => s.sync)
  const decided = useRef<typeof engine>(null)
  useLayoutEffect(() => {
    if (!engine || !canvasId || decided.current === engine) return
    const elements = [...engine.doc.elements()]
    if (!elements.length && sync !== 'connected') return
    decided.current = engine
    // 连线太多时默认只显示选中节点的连线
    if ([...engine.doc.edges()].length > 40) engine.setEdgesHidden(true)
    const boards = elements.filter((el) => el.nodeType === STORYBOARD_TYPE)
    const shots = boards.some((el) => Array.isArray(el.params?.shots) && el.params.shots.length)
    useCanvas
      .getState()
      .setMode(
        hasStartNode(canvasId)
          ? 'flow'
          : (rememberedMode(canvasId) ??
              (shots
                ? 'shots'
                : !elements.length || boards.length || elements.some((el) => isScriptDocument(el))
                  ? 'story'
                  : 'flow')),
      )
  }, [engine, canvasId, sync])
}
