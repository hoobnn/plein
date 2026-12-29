import { lazy, Suspense, useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { desktop } from './desktop'
import { useAgent } from './features/agent/store'
import { DesktopEvents } from './shell/DesktopEvents'
import { InterruptedDrafts } from './shell/InterruptedDrafts'
import { useUpdate } from './shell/desktopUpdateState'
import type { PresetTarget } from './features/presets/catalog'
import type { Section } from './features/settings/Settings'
import { Button } from './ui/Button'
import { DeferredPanel } from './ui/DeferredPanel'
import { DialogHost } from './ui/Dialog'
import { prefetchIdle } from './ui/idle'
import { TooltipHost } from './ui/Tooltip'
import { useCanvas } from './stores/canvas'
import { useLibrary } from './features/library/store'
import { useWelcomeReopen } from './features/onboarding/reopen'
import { useRoute } from './router'
import { useSession } from './stores/session'
import { watchPresetChanges } from './stores/catalog'
import { Mascot } from './ui/Mascot'
import { useMediaLibrary } from './features/media-library/store'
import { useCheckpoints } from './features/checkpoints/store'
import { EditorLoader as Editor } from './pages/EditorLoader'

const Home = lazy(() => import('./pages/Home').then((m) => ({ default: m.Home })))
const Login = lazy(() => import('./pages/Login').then((m) => ({ default: m.Login })))
const ProjectOpen = lazy(() =>
  import('./pages/ProjectOpen').then((m) => ({ default: m.ProjectOpen })),
)

const isEditableTarget = (target: Element | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLMediaElement ||
    target.closest('[data-plein-active], [role="dialog"], [role="menu"], [role="listbox"]') !==
      null)

type SettingsTarget = { section?: Section; preset?: PresetTarget }

export function App() {
  const [settings, setSettings] = useState<false | SettingsTarget>(false)
  const route = useRoute()
  const agentOpen = useAgent((s) => s.open)
  const libraryOpen = useLibrary((s) => s.open)
  const mediaOpen = useMediaLibrary((s) => !!s.open || !!s.target)
  const checkpointsOpen = useCheckpoints((s) => !!s.open)
  const ready = useSession((s) => s.status === 'ready' && !!s.info?.principal)
  useEffect(() => (ready ? watchPresetChanges() : undefined), [ready])
  const welcomeOpen = useWelcomeReopen((s) => s.open)
  const unauthenticated = useSession(
    (s) => s.status === 'ready' && !!s.info?.authRequired && !s.info.principal,
  )
  const settingsOpen = (ready || route.name === 'demo') && settings !== false
  useEffect(
    () =>
      prefetchIdle([
        () => import('./features/settings/SettingsHost'),
        () => import('./ui/DialogView'),
      ]),
    [],
  )
  useEffect(() => {
    if (!unauthenticated) return
    setSettings(false)
    useLibrary.getState().show(null)
    useMediaLibrary.getState().close()
    useMediaLibrary.getState().locate(null)
    useCheckpoints.getState().close()
    useAgent.getState().toggle(false)
    void useAgent.getState().enter(null)
  }, [unauthenticated])
  // 卡片、任务面板上的“去设置”（如密钥无效）直接打开对应分区
  useEffect(() => {
    const open = (e: Event) => setSettings((e as CustomEvent<SettingsTarget>).detail ?? {})
    window.addEventListener('plein:open-settings', open)
    return () => window.removeEventListener('plein:open-settings', open)
  }, [])
  useEffect(
    () =>
      desktop?.onMenuCommand((command) => {
        if (command === 'settings') {
          setSettings({})
          return
        }
        if (command === 'updates') {
          useUpdate.setState({ open: true })
          return
        }
        const engine = useCanvas.getState().engine
        if (
          engine &&
          !document.querySelector('[role=dialog]') &&
          !isEditableTarget(document.activeElement)
        ) {
          engine[command]()
          return
        }
        // CodeMirror 先处理自己的快捷键；普通输入框交给 Chromium 原生编辑。
        const target = document.activeElement ?? document.body
        const event = new KeyboardEvent('keydown', {
          key: command === 'selectAll' ? 'a' : 'z',
          code: command === 'selectAll' ? 'KeyA' : 'KeyZ',
          metaKey: desktop?.platform === 'darwin',
          ctrlKey: desktop?.platform !== 'darwin',
          shiftKey: command === 'redo',
          bubbles: true,
          cancelable: true,
        })
        if (target.dispatchEvent(event)) void desktop?.nativeEdit(command)
      }),
    [],
  )

  return (
    <>
      <Suspense
        fallback={
          <div role="status" className="p-6 text-sm text-ink-muted">
            正在打开工作区…
          </div>
        }
      >
        <AppContent onOpenSettings={() => setSettings({})} />
      </Suspense>
      {ready && (route.name === 'canvas' || agentOpen) ? (
        <DeferredPanel
          active
          load={() => import('./features/agent/Agent').then((m) => m.AgentDock)}
          props={{}}
          panel={
            agentOpen
              ? { name: '助手', onClose: () => useAgent.getState().toggle(false) }
              : undefined
          }
        />
      ) : ready && route.name !== 'demo' && route.name !== 'home' ? (
        <button
          type="button"
          aria-label="打开助手"
          className="plein-mascot-btn pointer-events-auto fixed right-3 bottom-2 z-30 rounded-full"
          onClick={() => useAgent.getState().toggle(true)}
        >
          <Mascot mood="idle" />
        </button>
      ) : null}
      {ready && (
        <>
          <InterruptedDrafts />
          <DeferredPanel
            active={welcomeOpen}
            panel={{ name: '新手引导', onClose: () => useWelcomeReopen.getState().dismiss() }}
            load={() =>
              import('./features/onboarding/WelcomeReopenHost').then((m) => m.WelcomeReopenHost)
            }
            props={{}}
          />
          <DeferredPanel
            active={!!libraryOpen}
            panel={{ name: '资产库', onClose: () => useLibrary.getState().show(null) }}
            load={() => import('./features/library/Library').then((m) => m.LibraryPanel)}
            props={{}}
          />
          <DeferredPanel
            active={mediaOpen}
            panel={{ name: '素材', onClose: () => useMediaLibrary.getState().locate(null) }}
            load={() =>
              import('./features/media-library/MediaLibrary').then((m) => m.MediaLibraryPanel)
            }
            props={{}}
          />
          <DeferredPanel
            active={checkpointsOpen}
            panel={{ name: '检查点', onClose: () => useCheckpoints.getState().close() }}
            load={() =>
              import('./features/checkpoints/Checkpoints').then((m) => m.CheckpointsPanel)
            }
            props={{}}
          />
        </>
      )}
      <DeferredPanel
        active={settingsOpen}
        panel={{ name: '设置', onClose: () => setSettings(false) }}
        load={() => import('./features/settings/SettingsHost').then((m) => m.SettingsHost)}
        props={{
          open: settingsOpen,
          initial: settings === false ? undefined : settings.section,
          preset: settings === false ? undefined : settings.preset,
          onClose: () => setSettings(false),
        }}
      />
      <DialogHost active={ready || route.name === 'demo'} />
      {(ready || route.name === 'demo') && <TooltipHost />}
      <DesktopEvents />
    </>
  )
}

function AppContent({ onOpenSettings }: { onOpenSettings(): void }) {
  const route = useRoute()
  const { status, info, error, refreshing, refresh } = useSession(
    useShallow((s) => ({
      status: s.status,
      info: s.info,
      error: s.error,
      refreshing: s.refreshing,
      refresh: s.refresh,
    })),
  )

  useEffect(() => {
    // StrictMode 与 Suspense 的 effect 重放不应重复启动读取或隐式重试。
    const session = useSession.getState()
    if (session.status === 'loading' && !session.refreshing) void refresh()
  }, [refresh])

  // 本地演示不依赖服务端，可用于性能测试：#/demo?n=1000
  if (route.name === 'demo') {
    const n = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('n') ?? 1000)
    return (
      <Editor
        onOpenSettings={onOpenSettings}
        source={{ kind: 'demo', count: Number.isFinite(n) ? n : 1000 }}
      />
    )
  }
  if (status === 'loading')
    return (
      <div
        className="flex h-full items-center justify-center gap-2 p-4 text-sm text-ink-muted"
        role="status"
      >
        <span className="ui-spinner size-4" />
        正在连接 Plein…
      </div>
    )
  if (status === 'offline') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-ink-muted">
        <p className="max-w-lg break-words" role="alert">
          无法连接 Plein{error ? `：${error}` : ''}
        </p>
        <p className="text-xs text-ink-subtle">请检查网络连接，确认 Plein 服务已启动后重试。</p>
        <Button
          onClick={() => {
            if (!useSession.getState().refreshing) void refresh()
          }}
          disabled={refreshing}
          aria-busy={refreshing}
          variant="secondary"
        >
          {refreshing ? '正在重试…' : '重试'}
        </Button>
      </div>
    )
  }
  if (info?.authRequired && !info.principal) return <Login setup={info.needsSetup} />
  if (route.name === 'invalid')
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-ink-muted">
        <p role="alert">链接格式不正确，无法打开此页面。</p>
        <p className="text-xs text-ink-subtle">请检查链接是否完整，或返回项目列表。</p>
        <a href="#/" className="ui-btn ui-btn-secondary">
          回到项目列表
        </a>
      </div>
    )
  if (route.name === 'project') return <ProjectOpen key={route.id} id={route.id} />
  if (route.name === 'canvas')
    return (
      <Editor
        onOpenSettings={onOpenSettings}
        key={route.id}
        source={{ kind: 'remote', canvasId: route.id }}
      />
    )
  return <Home onOpenSettings={onOpenSettings} />
}
