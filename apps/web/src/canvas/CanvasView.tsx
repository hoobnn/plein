import { referenceClipboard } from '@plein/capabilities'
import { Engine, isEditableTarget, type PreviewSize } from '@plein/canvas-core'
import {
  addResults,
  connect,
  createDoc,
  createElement,
  type ElementKind,
  type NodeResult,
  type PleinDoc,
  SCHEMA_VERSION,
} from '@plein/doc'
import { useEffect, useRef } from 'react'
import { WebsocketProvider } from 'y-websocket'
import * as Y from 'yjs'
import { api, assetUrls, syncUrl } from '../api/client'
import { navigate } from '../router'
import { useAgent } from '../features/agent/store'
import { assetMetaCache, loadAssetMeta } from '../stores/assetMeta'
import { type NoticeAction, useCanvas } from '../stores/canvas'
import { useCatalog } from '../stores/catalog'
import { canvasTheme, useTheme } from '../stores/theme'
import { demoAssetUrls, releaseDemoAssetUrls, seedDemo } from './demo'
import { importFiles, importText, revealImports } from './import'
import { beginImport } from './importProgress'
import { importLocation, watchImportView } from './importView'
import { openLocalCache, watchCacheWrites } from './localCache'
import { watchDocSync } from './syncBarrier'
import { activateNode, rendererRegistry } from './node-registry'
import { abortGroupRuns } from '../features/runs/groupRuns'
import { watchStale } from '../features/runs/stale'
import { NodeCards } from './nodeCards'
import { findNode, nodeElement } from './nodes'
import { CanvasOverlays } from './overlays'
import { ShotBadges } from './shotBadges'
import { applyPresetToNode } from './presets'
import { cancelNode, runNode } from '../features/runs/run'
import { watchVideoAspect } from './videoAspect'
import { watchStageAspect } from './stageAspect'
import { watchAgentRender } from './agentRender'
import { watchAgentUi } from './agentUi'
import { watchStageHistory } from '../features/stage/history'
import { watchMotionHistory } from '../features/motion/history'
import { droppedFiles, MAX_IMPORT_FILES } from './dropped'
import { CreationGuide } from '../features/creation-guide/CreationGuide'
import { attachWheelContinuation } from './wheelContinuation'

export type CanvasSource = { kind: 'remote'; canvasId: string } | { kind: 'demo'; count: number }

/** 画布上的预览图：图片缩略图（缩得很小时用 256 档）、视频封面、音频波形 */
function previewUrl(assetId: string, kind: ElementKind, size: PreviewSize) {
  if (kind === 'video') return assetUrls.variant(assetId, 'poster')
  if (kind === 'audio') return assetUrls.variant(assetId, 'waveform')
  return assetUrls.variant(assetId, size === 'small' ? 'thumb-256' : 'thumb-1024')
}

/** 视频的宽高比，取自入库时探测的尺寸（已按旋转元数据换算） */
async function videoRatio(assetId: string) {
  const { width, height } = await loadAssetMeta(assetId)
  return width && height ? width / height : null
}

/** 画布被删除时服务端以 4404 关闭同步连接 */
const CLOSE_DELETED = 4404

/** React 只负责挂载；相机与渲染完全脱离 React 渲染周期。 */
export function CanvasView({
  source,
  guidePresentation = 'floating',
  onGuideWidthChange,
}: {
  source: CanvasSource
  guidePresentation?: 'floating' | 'modal'
  onGuideWidthChange?(width: number): void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const openTextRef = useRef<((id: string) => void) | null>(null)
  const kind = source.kind
  const canvasId = source.kind === 'remote' ? source.canvasId : ''
  const count = source.kind === 'demo' ? source.count : 0

  useEffect(() => {
    const host = hostRef.current!
    const overlayRoot = overlayRef.current!
    const { attach, setSync, notify, setCanvasId } = useCanvas.getState()
    let disposed = false
    const cleanups: Array<() => void> = []

    const start = (
      doc: PleinDoc,
      assetUrl: (id: string, kind: ElementKind, size: PreviewSize) => string | undefined,
      awareness?: unknown,
      localAssets?: ReadonlyMap<string, string>,
    ) => {
      const engine = new Engine({
        host,
        doc,
        overlay: overlayRoot,
        clipboard: {
          // 记下来源画布：复制到另一张画布时不能凭同 id / 同名认领目标画布的素材。
          copy: (doc, ids) =>
            referenceClipboard.copy(doc, ids, { canvasId: canvasId || undefined }),
          paste: (target, data, opts) =>
            referenceClipboard.paste(target, data, { ...opts, canvasId: canvasId || undefined }),
        },
        assetUrl,
        theme: canvasTheme(useTheme.getState().name),
        renderers: rendererRegistry(),
        onInteractionInterrupted: () => {
          if (!disposed) notify('节点或连线已更新，本次操作已取消')
        },
      })
      // StrictMode 下 effect 会执行两次：init 未完成前不能 destroy
      engine.init().then(
        () => {
          if (disposed) return engine.destroy()
          const overlays = new CanvasOverlays(engine, overlayRoot, host, {
            originalUrl: (id) => localAssets?.get(id) ?? assetUrls.original(id),
            awareness,
          })
          const openText = (id: string) => overlays.activate(id)
          openTextRef.current = openText
          const badges = new ShotBadges(engine, overlayRoot)
          const cards = new NodeCards(engine, overlayRoot, {
            canvasId: canvasId || null,
            play: (id) => overlays.activate(id),
            run: runNode,
            cancel: cancelNode,
            applyPreset: (id, preset) =>
              applyPresetToNode(engine, useCatalog.getState().catalog, id, preset),
            thumbUrl: (id) => localAssets?.get(id) ?? assetUrls.variant(id, 'thumb-256'),
          })
          // 双击节点：进专属编辑器（分镜、序列等），其余聚焦生成器的提示词
          const offActivate = engine.onActivate((id) => {
            const el = engine.scene.get(id)
            if (el) activateNode(el)
          })
          const offStale = canvasId ? watchStale(engine, canvasId) : () => {}
          const offAspect = canvasId ? watchVideoAspect(engine, videoRatio) : () => {}
          const offStageAspect = watchStageAspect(doc)
          const offStageHistory = watchStageHistory(doc)
          const offMotionHistory = watchMotionHistory(doc)
          const detach = attach(engine, localAssets, awareness)
          // 端到端测试读画布状态、换算节点屏幕坐标用；只有 e2e 构建（--mode e2e）才有，正式构建会被摇掉
          const e2e = import.meta.env.MODE === 'e2e'
          if (e2e)
            (window as { __plein?: unknown }).__plein = {
              engine,
              // 离开保护用的未保存状态：e2e 等真实浏览器断言用
              unsaved: () => useCanvas.getState().localEdits,
              memoryStats: () => ({ markdown: overlays.stats, assetMeta: assetMetaCache.stats }),
              // 模拟小满改动了这些元素（光晕 + 光标）
              agentTouch: (ids: string[]) => {
                engine.flash(ids)
                useAgent.setState({ cursor: { ids, at: Date.now() } })
              },
              // 真实平台实验脚本（L4）批量搭画布用：按节点声明建节点、连线
              addNode: (input: {
                type: string
                name: string
                params: Record<string, unknown>
                x: number
                y: number
              }) => {
                const node = findNode(useCatalog.getState().catalog, input.type)
                if (!node) throw new Error(`没有节点类型 ${input.type}`)
                return createElement(engine.doc, {
                  ...nodeElement(node),
                  name: input.name,
                  params: { ...node.defaults, ...input.params },
                  x: input.x,
                  y: input.y,
                })
              },
              connect: (from: [string, string], to: [string, string]) =>
                !!connect(engine.doc, from, to),
              // 夹具造候选：走公开的文档命令，测试不重写结果容器的存储协议
              doc: {
                addResults: (id: string, results: NodeResult[], opts?: { adopt?: boolean }) =>
                  addResults(engine.doc, id, results, { ...opts, canvasId: canvasId || null }),
              },
            }
          // 开发时方便在控制台调试
          if (import.meta.env.DEV) (window as { plein?: unknown }).plein = engine
          const off = attachImport(engine, host)
          const offWheel = attachWheelContinuation(host)
          const offView = awareness ? publishView(engine, awareness as ViewAwareness) : () => {}
          const offAgentUi = awareness
            ? watchAgentUi(awareness as Parameters<typeof watchAgentUi>[0], engine, (id) =>
                navigate({ name: 'canvas', id }),
              )
            : () => {}
          const offTheme = useTheme.subscribe((s, prev) => {
            if (s.name !== prev.name) engine.setTheme(canvasTheme(s.name))
          })
          cleanups.push(() => {
            offView()
            offAgentUi()
            offStale()
            offAspect()
            offStageAspect()
            offStageHistory()
            offMotionHistory()
            offTheme()
            off()
            offWheel()
            offActivate()
            cards.destroy()
            badges.destroy()
            if (openTextRef.current === openText) openTextRef.current = null
            overlays.destroy()
            detach()
            engine.destroy()
            if (e2e) delete (window as { __plein?: unknown }).__plein
            if (import.meta.env.DEV) delete (window as { plein?: unknown }).plein
          })
          engine.zoomToFit()
        },
        (err) => {
          if (disposed) return
          console.error(err)
          // 只有确实拿不到 WebGL 才提示换浏览器；其余是画布内容或引擎的问题，直接给出原因
          const webgl = !!document.createElement('canvas').getContext('webgl2')
          notify(
            webgl
              ? `画布加载失败：${err instanceof Error ? err.message : String(err)}`
              : '画布加载失败：拿不到 WebGL，请开启硬件加速；桌面端请重启应用',
          )
        },
      )
    }

    if (kind === 'demo') {
      setSync('local')
      const doc = createDoc()
      seedDemo(doc, count)
      const urls = demoAssetUrls()
      start(doc, (id) => urls.get(id), undefined, urls)
      cleanups.push(() => {
        doc.destroy()
        releaseDemoAssetUrls(urls)
      })
    } else {
      setCanvasId(canvasId)
      const ydoc = new Y.Doc()
      // 本地缓存：上次打开过的画布不等服务端，先用缓存显示，同步完再补齐差异
      const local = openLocalCache(canvasId, ydoc, () => {
        const { sync, setSync } = useCanvas.getState()
        setSync(sync, false)
      })
      setSync('connecting', !!local)
      // 本机改动什么时候算安全（本机缓存或服务端确认）：离开保护据此判断
      let docSync: ReturnType<typeof watchDocSync> | null = null
      if (local) {
        const stop = watchCacheWrites(ydoc, local, (state) => {
          if (disposed) return
          useCanvas.getState().setCacheSaved(state === 'saved')
          if (state === 'saved') docSync?.cacheSaved()
          if (state === 'failed') setSync(useCanvas.getState().sync, false)
        })
        cleanups.push(stop)
      }
      const provider = new WebsocketProvider(syncUrl(), canvasId, ydoc)
      docSync = watchDocSync({
        canvasId,
        ydoc,
        remote: provider,
        cache: local ?? undefined,
        connected: () => provider.synced && useCanvas.getState().sync === 'connected',
        probe: (credential) => api.canvasSync(canvasId, credential),
        change: (dirty) => useCanvas.getState().setLocalEdits(dirty),
      })
      cleanups.push(() => docSync?.dispose())
      const offAgentRender = watchAgentRender(provider.awareness)
      provider.awareness.setLocalStateField('user', { name: '我', color: '#2869f0' })
      // 断线后 y-websocket 会反复「连接中 → 断开」重试：「连接中」不改状态，免得来回闪
      let lost = false
      provider.on('status', ({ status }: { status: string }) => {
        if (status === 'disconnected') {
          lost = true
          setSync('disconnected')
        } else if (status === 'connected' && !provider.synced) setSync('syncing')
      })
      provider.on('connection-close', (event: CloseEvent | null) => {
        if (disposed) return
        if (event?.code === CLOSE_DELETED) {
          provider.disconnect()
          void local?.clearData().catch(() => {})
          notify('画布不存在或已被删除', undefined, 'app')
          navigate({ name: 'home' }, { replace: true, force: true })
          return
        }
        // 一次都没连上时 y-websocket 不发「断开」状态：服务没起来、从缓存打开的画布也要显示离线
        lost = true
        setSync('disconnected')
      })
      let doc: PleinDoc | null = null
      const open = () => {
        doc = createDoc(ydoc)
        const opened = doc
        let readOnly = opened.readOnly
        cleanups.push(
          opened.subscribe(() => {
            if (!disposed && opened.readOnly && !readOnly)
              notify('这个画布已被新版本升级，当前只能查看，请刷新或更新应用')
            readOnly = opened.readOnly
          }),
        )
        start(doc, previewUrl, provider.awareness)
      }
      // 缓存已是当前版本：直接打开，迁移是空操作；旧版本缓存要等服务端完整状态再迁移
      void local?.whenSynced.then(() => {
        if (doc || disposed || provider.synced) return
        if (ydoc.getMap('meta').get('schemaVersion') !== SCHEMA_VERSION) return
        open()
        if (!lost) setSync('cached')
      })
      const onSync = (synced: boolean) => {
        if (!synced || disposed) return
        setSync('connected')
        lost = false
        // 重连后确认服务端确实拿到了断线期间的改动，才解除离开保护
        void docSync.confirmNow()
        if (!doc) return open()
        // 从缓存打开或断线重连：期间加载失败的预览图重新加载
        useCanvas.getState().engine?.reloadMedia()
        // 从缓存打开的：服务端状态到齐后再检查一次版本（可能已被更新的客户端升级）
        const wasReadOnly = doc.readOnly
        doc.migrate()
        if (doc.readOnly && !wasReadOnly) {
          notify('这个画布已被新版本升级，当前只能查看，请刷新或更新应用')
          useCanvas.getState().engine?.refreshState()
        }
      }
      provider.on('sync', onSync)
      cleanups.push(() => {
        offAgentRender()
        provider.destroy()
        void local?.destroy().catch(() => {})
        doc?.destroy()
        ydoc.destroy()
        useCanvas.getState().setLocalEdits(false)
      })
    }

    return () => {
      disposed = true
      for (const c of cleanups.reverse()) c()
      abortGroupRuns()
      setSync('local')
      useCanvas.getState().setCacheSaved(true)
      setCanvasId(null)
    }
  }, [kind, canvasId, count])

  return (
    <div className="absolute inset-0 isolate overflow-clip">
      <div
        ref={hostRef}
        tabIndex={-1}
        className="absolute inset-0 touch-none select-none outline-none"
      />
      {/* DOM 覆盖层：Markdown 正文、编辑器、播放器，跟随相机变换 */}
      {kind === 'remote' && (
        <CreationGuide
          key={canvasId}
          canvasId={canvasId}
          presentation={guidePresentation}
          onWidthChange={onGuideWidthChange}
          onOpenText={(id) => openTextRef.current?.(id)}
        />
      )}
      <div
        ref={overlayRef}
        className="plein-overlay pointer-events-none absolute left-0 top-0 origin-top-left"
      />
    </div>
  )
}

/** 拖入文件、粘贴文件或文本导入到画布 */
function attachImport(engine: Engine, host: HTMLElement) {
  let disposed = false
  const center = () => {
    const r = engine.camera.viewRect
    return { x: r.x + r.w / 2, y: r.y + r.h / 2 }
  }
  const run = async (all: File[], at: { x: number; y: number }) => {
    if (!all.length || disposed) return
    const files = all.slice(0, MAX_IMPORT_FILES)
    const batch = beginImport(engine, files.length)
    const view = watchImportView(engine, batch.signal)
    const notes: string[] = []
    let action: NoticeAction | undefined
    try {
      const res = await importFiles(engine, files, at, batch.progress, {
        signal: batch.signal,
        select: false,
      })
      if (disposed) return
      if (view.unchanged()) revealImports(engine, res.created)
      else if (res.created.length) {
        notes.push(`已导入 ${res.created.length} 个素材`)
        action = importLocation(engine, res.created)
      }
      if (res.skipped.length) {
        const shown = res.skipped.slice(0, 3).map((s) => `${s.name}（${s.reason}）`)
        notes.push(
          `${res.skipped.length} 个文件未导入：${shown.join('，')}${res.skipped.length > 3 ? ' 等' : ''}`,
        )
      }
      if (all.length > files.length)
        notes.push(
          `一次最多导入 ${MAX_IMPORT_FILES} 个文件，其余 ${all.length - files.length} 个没有导入`,
        )
    } catch (error) {
      if (!disposed && !batch.signal.aborted)
        notes.push(error instanceof Error ? error.message : '素材导入失败')
    } finally {
      view.dispose()
      batch.finish(notes, action)
    }
  }

  const onDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }
  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer?.files.length) return
    e.preventDefault()
    const at = engine.clientToWorld(e.clientX, e.clientY)
    void droppedFiles(e.dataTransfer).then((files) => run(files, at))
  }
  const onPaste = (e: ClipboardEvent) => {
    // 引擎已处理 plein 自己的剪贴板格式
    if (e.defaultPrevented || isEditableTarget(e.target) || engine.doc.readOnly) return
    const files = [...(e.clipboardData?.files ?? [])]
    if (files.length) {
      e.preventDefault()
      void run(files, center())
      return
    }
    const text = e.clipboardData?.getData('text/plain')?.trim()
    if (text) {
      e.preventDefault()
      importText(engine, text, center())
    }
  }
  const onImportRequest = (e: Event) => void run((e as CustomEvent<File[]>).detail, center())

  host.addEventListener('dragover', onDragOver)
  host.addEventListener('drop', onDrop)
  window.addEventListener('paste', onPaste)
  window.addEventListener('plein:import', onImportRequest)
  return () => {
    disposed = true
    host.removeEventListener('dragover', onDragOver)
    host.removeEventListener('drop', onDrop)
    window.removeEventListener('paste', onPaste)
    window.removeEventListener('plein:import', onImportRequest)
  }
}

interface ViewAwareness {
  setLocalStateField(field: string, value: unknown): void
}

/**
 * 把选区和视口节流发布到 awareness：服务端的智能体据此知道用户选中了什么、正在看哪里
 * （见 apps/server/src/agent/tools.ts 的 viewOf）。
 */
function publishView(engine: Engine, awareness: ViewAwareness) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastActiveAt = 0
  const publish = () => {
    timer = undefined
    const r = engine.camera.viewRect
    if (document.visibilityState === 'visible' && document.hasFocus()) lastActiveAt = Date.now()
    awareness.setLocalStateField('view', {
      uiVersion: 2,
      selection: engine.selection.values().slice(0, 200),
      viewport: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) },
      at: lastActiveAt,
    })
  }
  const schedule = () => {
    timer ??= setTimeout(publish, 250)
  }
  publish()
  const offState = engine.onStateChange(schedule)
  const offMove = engine.onMove(schedule)
  const onFocus = () => publish()
  window.addEventListener('focus', onFocus)
  return () => {
    clearTimeout(timer)
    offState()
    offMove()
    window.removeEventListener('focus', onFocus)
    awareness.setLocalStateField('view', null)
  }
}
