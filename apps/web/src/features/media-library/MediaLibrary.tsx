import type { CompositionSourceRef } from '@plein/plugin-sdk'
import {
  MEDIA_SEARCH_MAX_LENGTH,
  type MediaLibraryItem,
  type MediaLibraryPage,
  type MediaSource,
  type Project,
} from '@plein/protocol'
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { api, ApiError, assetUrls } from '../../api/client'
import { elementFor } from '../../canvas/import'
import { downloadAll } from '../../canvas/grid'
import { formatTimecode } from '../../canvas/media'
import { placeElement } from '../../canvas/nodes'
import { navigate } from '../../router'
import { switchMode, useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { EmptyState } from '../../ui/EmptyState'
import { bytes, fullTime } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { Modal, ModalHeader } from '../../ui/Modal'
import { AnimatePresence, useOverlayClosing } from '../../ui/motion'
import { Select } from '../../ui/Select'
import { useLibrary } from '../library/store'
import { revealInStudio } from '../studio/reveal'
import { mediaApi } from './client'
import { useCompositionSourcePicker } from './CompositionSourcePicker'
import { referencesAsset, sourceHint } from './source'
import { type MediaPick, useMediaLibrary } from './store'

/** 下载时的文件名：去掉路径不允许的字符，过长时截断 */
const fileTitle = (name: string) =>
  name
    .replace(/[\\/:*?"<>|]/g, ' ')
    .trim()
    .slice(0, 60)

function invalidCursor(reason: unknown) {
  return reason instanceof ApiError && reason.status === 400 && reason.code === 'invalid'
}

export function MediaLibraryPanel() {
  const open = useMediaLibrary((s) => s.open),
    target = useMediaLibrary((s) => s.target)
  const engine = useCanvas((s) => s.engine),
    canvasId = useCanvas((s) => s.canvasId),
    sync = useCanvas((s) => s.sync)
  useEffect(() => {
    if (!target?.canvasId || target.canvasId !== canvasId || !engine || sync !== 'connected') return
    const node = target.nodeId ? engine.doc.get(target.nodeId) : undefined
    if (node && referencesAsset(node, target.assetId) && useCanvas.getState().mode !== 'flow') {
      if (!revealInStudio(engine, node.id)) {
        switchMode('flow')
        engine.selection.set([node.id])
        engine.zoomToFit([node.id])
      }
    } else if (!node) useCanvas.getState().notify('来源节点已不在画布上')
    else if (!referencesAsset(node, target.assetId))
      useCanvas.getState().notify('来源节点已不再引用此素材，未执行定位')
    else {
      engine.selection.set([node.id])
      engine.zoomToFit([node.id])
    }
    useMediaLibrary.getState().locate(null)
  }, [target, engine, canvasId, sync])
  return (
    <AnimatePresence>
      {open && (
        <Panel
          key={open.pick ? `pick:${open.pick.title}` : (open.projectId ?? 'all')}
          projectId={open.projectId}
          pick={open.pick}
        />
      )}
    </AnimatePresence>
  )
}

/** 列表里一项的说明：在哪个项目、哪张画布 */
function whereabouts(asset: MediaLibraryItem, projects: readonly Project[]) {
  const source = asset.sources.find((item) => item.type === 'canvas') ?? asset.sources[0]
  if (!source) return '未关联到现存项目'
  const project = projects.find((item) => item.id === source.projectId)?.title
  const canvas = source.type === 'canvas' ? source.label.split(' / ')[0] : ''
  return [project, canvas !== project && canvas].filter(Boolean).join(' · ') || '资产库'
}

const nameOf = (asset: MediaLibraryItem) => asset.title || asset.name

function Panel({ projectId: initialProject, pick }: { projectId?: string; pick?: MediaPick }) {
  const close = () => useMediaLibrary.getState().close()
  const [projectId, setProjectId] = useState(initialProject ?? '')
  const [projects, setProjects] = useState<Project[]>([])
  // query 保留组词草稿，searchQuery 只包含已确认的搜索内容。
  const [kind, setKind] = useState<string>(pick?.kind ?? ''),
    [query, setQuery] = useState(''),
    [searchQuery, setSearchQuery] = useState(''),
    [debounced, setDebounced] = useState('')
  const composing = useRef(false)
  const queryTooLong = searchQuery.trim().length > MEDIA_SEARCH_MAX_LENGTH
  const queryProblemId = useId()
  const [page, setPage] = useState<MediaLibraryPage>({ items: [], nextCursor: null })
  const [selected, setSelected] = useState<MediaLibraryItem | null>(null)
  const [scope, setScope] = useState<'' | 'adopted' | 'removed'>('')
  // 多选：挑选素材时用，也用于批量下载
  const [marking, setMarking] = useState(!!pick)
  const [marked, setMarked] = useState<readonly MediaLibraryItem[]>([])
  const [removing, setRemoving] = useState(false)
  const changeScope = (next: typeof scope) => {
    if ((next === 'removed') !== (scope === 'removed')) setMarked([])
    setScope(next)
  }
  const downloads = useRef<AbortController | null>(null)
  const [saving, setSaving] = useState('')
  const [feedback, setFeedback] = useState<{
    text: string
    failed?: boolean
    undo?(): void
  } | null>(null)
  useEffect(() => () => downloads.current?.abort(), [])
  const mark = (asset: MediaLibraryItem) =>
    setMarked((now) =>
      now.some((item) => item.id === asset.id)
        ? now.filter((item) => item.id !== asset.id)
        : pick && !pick.multiple
          ? [asset]
          : [...now, asset],
    )
  const finishPick = (items: readonly MediaLibraryItem[]) => {
    if (!pick || !items.length) return
    close()
    pick.onPick([...items])
  }
  const download = async (items: readonly MediaLibraryItem[]) => {
    if (downloads.current || !items.length) return
    const controller = new AbortController()
    downloads.current = controller
    setSaving(`正在下载 1 / ${items.length}`)
    const result = await downloadAll(
      items.map((item) => ({ assetId: item.id, name: fileTitle(nameOf(item)) })),
      controller.signal,
      (done, failed) =>
        setSaving(`正在下载 ${Math.min(items.length, done + failed + 1)} / ${items.length}`),
    )
    downloads.current = null
    if (controller.signal.aborted) return
    setSaving(result.failed.length ? `${result.failed.length} 个文件下载失败，请重试` : '')
    if (!result.failed.length) setMarked([])
  }
  /** 从列表删除或恢复；画布和资产库里的使用不受影响 */
  const setRemoved = async (items: readonly MediaLibraryItem[], removed: boolean) => {
    if (removing) return
    setRemoving(true)
    const ids = items.map((item) => item.id)
    setFeedback(null)
    const { changed, processed, error } = await mediaApi.setRemoved(ids, removed)
    setRemoving(false)
    const completed = new Set(ids.slice(0, processed))
    setMarked((now) => now.filter((item) => !completed.has(item.id)))
    setRefresh((n) => n + 1)
    // 画布上方的提示条会被这个面板盖住，结果和撤销直接写在面板里
    setFeedback({
      text:
        `已${removed ? '删除' : '恢复'} ${changed.length} 个素材` +
        (error ? `，另有 ${ids.length - processed} 个未确认。${error}` : ''),
      failed: !!error,
      undo: !changed.length
        ? undefined
        : async () => {
            setFeedback(null)
            setRemoving(true)
            const result = await mediaApi.setRemoved(changed, !removed)
            setRemoving(false)
            setRefresh((n) => n + 1)
            if (result.error)
              setFeedback({
                text: `已撤销 ${result.changed.length} 个，另有 ${changed.length - result.processed} 个未确认。${result.error}`,
                failed: true,
              })
          },
    })
  }
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [placeError, setPlaceError] = useState(''),
    [refresh, setRefresh] = useState(0)
  const [failedMore, setFailedMore] = useState<'retry' | 'restart' | null>(null)
  const request = useRef<AbortController | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (selected) {
      // 窄屏详情取代了列表，键盘焦点也随之进入；双栏时留在选中的卡片。
      if (backButton.current?.getClientRects().length)
        backButton.current.focus({ preventScroll: true })
      return
    }
    const id = returnTo.current
    if (!id) return
    returnTo.current = null
    list.current
      ?.querySelector<HTMLButtonElement>(`[data-media-asset="${CSS.escape(id)}"]`)
      ?.focus({ preventScroll: true })
  }, [selected])
  const engine = useCanvas((s) => s.engine),
    canvasId = useCanvas((s) => s.canvasId)
  const readOnly = useSyncExternalStore(
    useCallback(
      (notify) => {
        if (!engine) return () => {}
        const offState = engine.onStateChange(notify)
        const offDoc = engine.doc.subscribe(notify)
        return () => {
          offState()
          offDoc()
        }
      },
      [engine],
    ),
    () => engine?.doc.readOnly ?? true,
  )
  const [preview, setPreview] = useState<MediaLibraryItem | null>(null)
  const [placing, setPlacing] = useState(false)
  const placement = useRef<AbortController | null>(null)
  const entry = useMediaLibrary((state) => state.open)
  const searching = searchQuery.trim() !== debounced
  const detail = !searching && !queryTooLong ? selected : null
  const assetId = detail?.id
  const placementScope = useMemo(
    () => ({ entry, engine, canvasId, assetId }),
    [entry, engine, canvasId, assetId],
  )
  const sourcePicker = useCompositionSourcePicker(
    placementScope,
    !readOnly && !!engine && !!canvasId,
  )
  useLayoutEffect(() => {
    setPlaceError('')
    setPlacing(false)
    return () => {
      placement.current?.abort()
      placement.current = null
    }
  }, [placementScope])
  const visibleItems = searching || queryTooLong ? [] : page.items
  const narrowed = !!query.trim() || !!scope || !!projectId || (!pick && !!kind)
  const clearFilters = () => {
    setQuery('')
    setSearchQuery('')
    changeScope('')
    setProjectId('')
    if (!pick) setKind('')
  }
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    const controller = new AbortController()
    api.projects().then(
      (rows) => {
        if (!controller.signal.aborted) setProjects(rows)
      },
      () => {},
    )
    return () => controller.abort()
  }, [])
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(searchQuery.trim()), 250)
    return () => clearTimeout(timer)
  }, [searchQuery])
  useEffect(() => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    setFailedMore(null)
    setPage({ items: [], nextCursor: null })
    setSelected(null)
    if (debounced.length > MEDIA_SEARCH_MAX_LENGTH) {
      setBusy(false)
      return () => controller.abort()
    }
    mediaApi
      .list(
        {
          projectId: projectId || undefined,
          kind: kind || undefined,
          q: debounced,
          adopted: scope === 'adopted' ? '1' : undefined,
          removed: scope === 'removed' ? '1' : undefined,
        },
        controller.signal,
      )
      .then(
        (result) => {
          if (!controller.signal.aborted) setPage(result)
        },
        (reason: Error) => {
          if (!controller.signal.aborted) setError(reason.message)
        },
      )
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [projectId, kind, debounced, scope, refresh])
  const more = async () => {
    if (!page.nextCursor || busy) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    setFailedMore(null)
    try {
      const result = await mediaApi.list(
        {
          projectId: projectId || undefined,
          kind: kind || undefined,
          q: debounced,
          adopted: scope === 'adopted' ? '1' : undefined,
          removed: scope === 'removed' ? '1' : undefined,
          cursor: page.nextCursor,
        },
        controller.signal,
      )
      if (!controller.signal.aborted)
        setPage((old) => ({
          items: [...old.items, ...result.items],
          nextCursor: result.nextCursor,
        }))
    } catch (reason) {
      if (!controller.signal.aborted) {
        const restart = invalidCursor(reason)
        setFailedMore(restart ? 'restart' : 'retry')
        if (restart) setPage((old) => ({ ...old, nextCursor: null }))
        setError((reason as Error).message)
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  const canPlace = () => {
    const state = useCanvas.getState()
    return (
      !!engine &&
      !!canvasId &&
      !engine.doc.readOnly &&
      state.engine === engine &&
      state.canvasId === canvasId &&
      useMediaLibrary.getState().open !== null
    )
  }
  const finishPlace = (asset: MediaLibraryItem, source?: CompositionSourceRef) => {
    if (!engine || !canPlace()) return
    const input = elementFor(asset, source)
    if (!input) return
    const view = engine.camera.viewRect
    const id = placeElement(engine, input, {
      x: view.x + view.w / 2,
      y: view.y + view.h / 2,
    })
    close()
    // 其他页面看不到画布上的元素，放入后直接带过去
    if (useCanvas.getState().mode !== 'flow') switchMode('flow')
    engine.selection.set([id])
    engine.zoomToFit([id])
    useCanvas.getState().notify(`已添加到画布：${nameOf(asset)}`)
  }
  const place = async (asset: MediaLibraryItem) => {
    if (!canPlace() || placement.current) return
    const controller = new AbortController()
    const entry = useMediaLibrary.getState().open
    placement.current = controller
    setPlacing(true)
    // 放入失败单独提示，不能盖掉列表自己的错误，重试也要重试放入而不是重读列表。
    setPlaceError('')
    try {
      const source = await sourcePicker.resolve(asset)
      if (controller.signal.aborted || !canPlace() || useMediaLibrary.getState().open !== entry)
        return
      finishPlace(asset, source)
    } catch (reason) {
      if (!controller.signal.aborted && canPlace() && (reason as Error).name !== 'AbortError')
        setPlaceError(`读取素材源工程失败：${(reason as Error).message}`)
    } finally {
      if (placement.current === controller) placement.current = null
      if (!controller.signal.aborted) setPlacing(false)
    }
  }
  return (
    <>
      <Modal label={pick?.title ?? '素材'} onClose={close} isolateKeys size="lg" tall>
        <ModalHeader title={pick?.title ?? '素材'} onClose={close}>
          {!pick && (
            <Button
              variant="secondary"
              aria-pressed={marking}
              onClick={() => {
                setMarking(!marking)
                setMarked([])
                setSelected(null)
              }}
            >
              {marking ? '取消多选' : '多选'}
            </Button>
          )}
          <Button
            variant="secondary"
            onClick={() => setRefresh((n) => n + 1)}
            disabled={busy || searching || queryTooLong}
          >
            <Icon name="retry" />
            刷新
          </Button>
        </ModalHeader>
        <div className="flex flex-wrap gap-2 border-b border-line px-5 py-3">
          <label className="home-search flex-1">
            <Icon name="search" />
            <input
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                if (!composing.current && !(event.nativeEvent as InputEvent).isComposing)
                  setSearchQuery(event.target.value)
              }}
              onCompositionStart={() => {
                composing.current = true
              }}
              onCompositionEnd={(event) => {
                composing.current = false
                setQuery(event.currentTarget.value)
                setSearchQuery(event.currentTarget.value)
              }}
              onBlur={(event) => {
                if (!composing.current) return
                composing.current = false
                setQuery(event.currentTarget.value)
                setSearchQuery(event.currentTarget.value)
              }}
              placeholder="搜索主体、镜头内容、文件名或项目"
              aria-label="搜索素材"
              aria-invalid={queryTooLong}
              aria-describedby={queryTooLong ? queryProblemId : undefined}
            />
          </label>
          <Select
            aria-label="关联项目"
            value={projectId}
            onChange={setProjectId}
            options={[
              { value: '', label: '全部项目' },
              ...projects.map((p) => ({ value: p.id, label: p.title })),
            ]}
            className="w-48"
          />
          {!pick && (
            <Select
              aria-label="素材类型"
              value={kind}
              onChange={setKind}
              options={[
                { value: '', label: '全部类型' },
                { value: 'image', label: '图片' },
                { value: 'video', label: '视频' },
                { value: 'audio', label: '音频' },
              ]}
              className="w-28"
            />
          )}
          <Select
            aria-label="显示范围"
            value={scope}
            onChange={(value) => changeScope(value as typeof scope)}
            options={[
              { value: '', label: '全部版本' },
              { value: 'adopted', label: '仅已采用' },
              ...(pick ? [] : [{ value: 'removed', label: '已删除' }]),
            ]}
            className="w-28"
          />
        </div>
        {queryTooLong && (
          <p
            id={queryProblemId}
            role="alert"
            className="border-b border-line px-5 py-2 text-xs text-danger"
          >
            搜索内容最多 {MEDIA_SEARCH_MAX_LENGTH} 个字符，修改后会自动重新搜索。
          </p>
        )}
        {error && !queryTooLong && (
          <div role="alert" className="px-5 py-3 text-sm text-danger">
            {error}
            <Button
              variant="quiet"
              size="sm"
              className="ml-2"
              disabled={busy || searching}
              onClick={() => {
                if (failedMore === 'retry') void more()
                else setRefresh((n) => n + 1)
              }}
            >
              {failedMore === 'restart' ? '重新读取素材' : '重试'}
            </Button>
          </div>
        )}
        {feedback && (
          <div
            role={feedback.failed ? 'alert' : 'status'}
            className={`flex min-h-10 flex-none items-center gap-3 border-b border-line bg-surface-2 px-5 text-sm ${feedback.failed ? 'text-danger' : ''}`}
          >
            <span className="min-w-0 break-words">{feedback.text}</span>
            {feedback.undo && (
              <Button variant="secondary" size="sm" onClick={feedback.undo}>
                撤销
              </Button>
            )}
            <Button
              aria-label="收起提示"
              title="收起提示"
              variant="quiet"
              size="sm"
              iconOnly
              className="ml-auto"
              onClick={() => setFeedback(null)}
            >
              <Icon name="x" size={14} />
            </Button>
          </div>
        )}
        <div className="flex min-h-0 flex-1">
          <div
            ref={list}
            className={`ui-scrollbar min-w-0 flex-1 overflow-y-auto p-5 ${detail ? 'hidden compact:block' : ''}`}
            aria-busy={busy || searching}
          >
            {!visibleItems.length ? (
              <EmptyState
                icon={queryTooLong ? 'search' : 'library'}
                title={
                  queryTooLong
                    ? '搜索内容过长'
                    : busy || searching
                      ? '正在读取素材…'
                      : error
                        ? '素材读取失败'
                        : narrowed
                          ? '没有找到素材'
                          : '还没有素材'
                }
                hint={
                  queryTooLong
                    ? '修改后会自动重新搜索。'
                    : busy || searching
                      ? undefined
                      : error
                        ? '可以点击上方重试，或调整筛选后重新读取。'
                        : narrowed
                          ? '请更换关键词，或清空搜索和筛选。'
                          : '导入和生成的图片、视频、音频都会在这里。'
                }
                action={
                  narrowed && !queryTooLong && !busy && !searching && !error ? (
                    <Button variant="secondary" onClick={clearFilters}>
                      清空搜索和筛选
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div
                className={`grid grid-cols-2 gap-3 sm:grid-cols-3 ${detail ? 'lg:grid-cols-4' : 'lg:grid-cols-5'}`}
              >
                {visibleItems.map((asset) => (
                  <button
                    type="button"
                    key={asset.id}
                    data-media-asset={asset.id}
                    aria-label={`${marking ? '选择' : '查看'}素材 ${nameOf(asset)}`}
                    aria-pressed={
                      marking
                        ? marked.some((item) => item.id === asset.id)
                        : selected?.id === asset.id
                    }
                    title={nameOf(asset)}
                    onClick={() =>
                      marking ? mark(asset) : setSelected(selected?.id === asset.id ? null : asset)
                    }
                    onDoubleClick={() => finishPick([asset])}
                    className={`relative overflow-hidden rounded-xl border bg-surface-2 text-left transition-colors ${(marking ? marked.some((item) => item.id === asset.id) : selected?.id === asset.id) ? 'border-accent' : 'border-line hover:border-ink-subtle hover:bg-surface-3 hover:shadow-2'}`}
                  >
                    {marking && marked.some((item) => item.id === asset.id) && (
                      <span className="absolute top-2 right-2 grid size-5 place-items-center rounded-full bg-accent text-on-accent">
                        <Icon name="check" size={12} />
                      </span>
                    )}
                    <div className="relative flex aspect-4/3 items-center justify-center overflow-hidden bg-canvas">
                      {asset.kind === 'audio' ? (
                        <Icon name="audio" size={24} />
                      ) : (
                        <MediaImage
                          src={assetUrls.variant(
                            asset.id,
                            asset.kind === 'video' ? 'poster' : 'thumb-256',
                          )}
                          alt=""
                          className="h-full w-full object-contain"
                        />
                      )}
                      {asset.kind !== 'image' && (
                        <span className="ui-badge absolute bottom-2 left-2">
                          <Icon name={asset.kind === 'video' ? 'play' : 'audio'} size={12} />
                          {asset.duration ? formatTimecode(Math.round(asset.duration)) : null}
                        </span>
                      )}
                    </div>
                    <div className="px-3 py-2">
                      <span className="block truncate text-sm font-medium">{nameOf(asset)}</span>
                      <span className="mt-1 block truncate text-xs text-ink-subtle">
                        {whereabouts(asset, projects)}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}
            {page.nextCursor && !searching && (
              <Button
                variant="secondary"
                className="mx-auto mt-5"
                onClick={() => void more()}
                disabled={busy}
              >
                {busy ? '读取中…' : '加载更多素材'}
              </Button>
            )}
          </div>
          {detail && (
            <div className="ui-scrollbar w-full min-w-0 flex-none overflow-y-auto border-line p-4 compact:w-80 compact:border-l">
              <Button
                ref={backButton}
                variant="secondary"
                className="mb-3 compact:hidden"
                onClick={() => {
                  returnTo.current = detail.id
                  setSelected(null)
                }}
              >
                <Icon name="chevronLeft" />
                返回素材列表
              </Button>
              <MediaDetail
                key={detail.id}
                asset={detail}
                onPreview={() => setPreview(detail)}
                onPlace={() => void place(detail)}
                onDownload={() => void download([detail])}
                removed={scope === 'removed'}
                removing={removing}
                onRemove={() => void setRemoved([detail], scope !== 'removed')}
                downloading={saving}
                placeError={placeError}
                placeDisabledReason={
                  !engine || !canvasId
                    ? '打开一张画布后可以添加'
                    : readOnly
                      ? '当前画布为只读，不能添加素材'
                      : placing
                        ? '正在读取素材源工程…'
                        : undefined
                }
                onClose={close}
              />
            </div>
          )}
        </div>
        {marking && (
          <footer className="flex items-center gap-2 border-t border-line px-5 py-3">
            <span className="flex-1 text-sm text-ink-muted" role="status">
              {saving || (marked.length ? `已选 ${marked.length} 个` : '点击素材进行选择')}
            </span>
            {marked.length > 0 && marked[0]!.kind === 'audio' && pick && (
              <MediaPlayer key={marked[0]!.id} asset={marked[0]!} className="h-8" />
            )}
            {pick ? (
              <Button
                variant="primary"
                disabled={!marked.length}
                onClick={() => finishPick(marked)}
              >
                使用所选{pick.multiple && marked.length > 1 ? ` ${marked.length} 个` : ''}
              </Button>
            ) : (
              <>
                <Button
                  variant="secondary"
                  disabled={!marked.length || removing}
                  onClick={() => void setRemoved(marked, scope !== 'removed')}
                >
                  <Icon name={scope === 'removed' ? 'undo' : 'trash'} size={16} />
                  {scope === 'removed' ? '恢复所选' : '删除所选'}
                </Button>
                <Button
                  variant="primary"
                  disabled={!marked.length || saving.startsWith('正在')}
                  onClick={() => void download(marked)}
                >
                  <Icon name="download" size={16} />
                  下载所选
                </Button>
              </>
            )}
          </footer>
        )}
      </Modal>
      {sourcePicker.picker}
      <AnimatePresence>
        {preview && (
          <MediaPreview key={preview.id} asset={preview} onClose={() => setPreview(null)} />
        )}
      </AnimatePresence>
    </>
  )
}

function MediaDetail({
  asset,
  onPreview,
  onPlace,
  onDownload,
  removed,
  removing,
  onRemove,
  downloading,
  placeError,
  placeDisabledReason,
  onClose,
}: {
  onDownload(): void
  /** 正在看已删除的素材 */
  removed: boolean
  removing: boolean
  onRemove(): void
  downloading: string
  asset: MediaLibraryItem
  onPreview(): void
  onPlace(): void
  placeError?: string
  placeDisabledReason?: string
  onClose(): void
}) {
  const [sources, setSources] = useState<MediaSource[]>(asset.sources),
    [cursor, setCursor] = useState<string | null>(null),
    [error, setError] = useState('')
  const placeReasonId = useId()
  const [category, setCategory] = useState('character')
  const [busy, setBusy] = useState(true)
  const [retryCursor, setRetryCursor] = useState<string | undefined>()
  const [restart, setRestart] = useState(false)
  const request = useRef<AbortController | null>(null)
  const load = useCallback(
    async (next?: string) => {
      if (request.current) return
      const controller = new AbortController()
      request.current = controller
      setBusy(true)
      setError('')
      setRestart(false)
      setRetryCursor(next)
      try {
        const result = await mediaApi.sources(asset.id, next, controller.signal)
        if (!controller.signal.aborted) {
          setSources((old) => (next ? [...old, ...result.items] : result.items))
          setCursor(result.nextCursor)
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          if (next && invalidCursor(reason)) {
            setRetryCursor(undefined)
            setCursor(null)
            setRestart(true)
            setError('来源分页无效，请重新读取来源。')
          } else setError((reason as Error).message)
        }
      } finally {
        if (request.current === controller) {
          request.current = null
          if (!controller.signal.aborted) setBusy(false)
        }
      }
    },
    [asset.id],
  )
  useEffect(() => {
    void load()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [load])
  const locate = (source: MediaSource) => {
    if (!source.locatable || !source.canvasId || !source.nodeId) return
    useMediaLibrary
      .getState()
      .locate({ canvasId: source.canvasId, nodeId: source.nodeId, assetId: asset.id })
    if (useCanvas.getState().canvasId !== source.canvasId)
      navigate({ name: 'canvas', id: source.canvasId })
  }
  const save = () => {
    if (asset.kind === 'audio') return
    onClose()
    useLibrary
      .getState()
      .show(
        asset.kind === 'video'
          ? 'effect'
          : (category as 'character' | 'scene' | 'prop' | 'style' | 'effect'),
        {
          // 镜头名太长，不适合当资产名，留给用户填
          name: nameOf(asset) === asset.name ? asset.name : undefined,
          images: asset.kind === 'image' ? [asset.id] : [],
          videos: asset.kind === 'video' ? [asset.id] : [],
        },
      )
  }
  return (
    <div className="flex flex-col gap-4">
      <h3 className="line-clamp-3 break-words text-sm font-medium" title={nameOf(asset)}>
        {nameOf(asset)}
      </h3>
      {asset.kind === 'audio' ? (
        <MediaPlayer asset={asset} className="w-full" />
      ) : (
        <button
          type="button"
          aria-label="放大查看素材"
          onClick={onPreview}
          title={asset.kind === 'video' ? '播放视频' : '放大查看'}
          className="relative overflow-hidden rounded-lg bg-canvas"
        >
          {asset.kind === 'video' && (
            <span className="ui-badge absolute bottom-2 left-2">
              <Icon name="play" size={12} />
              播放
            </span>
          )}
          <MediaImage
            src={assetUrls.variant(asset.id, asset.kind === 'video' ? 'poster' : 'thumb-1024')}
            alt={asset.name}
            className="max-h-52 w-full object-contain"
          />
        </button>
      )}
      <p className="text-xs text-ink-subtle">
        {bytes(asset.size)}
        {asset.width && asset.height ? ` · ${asset.width} × ${asset.height}` : ''}
        {asset.duration ? ` · ${asset.duration.toFixed(1)} 秒` : ''}
        <br />
        {fullTime(asset.createdAt)}
      </p>
      <Button
        variant="primary"
        disabled={!!placeDisabledReason}
        title={placeDisabledReason}
        aria-describedby={placeDisabledReason ? placeReasonId : undefined}
        onClick={onPlace}
      >
        添加到画布
      </Button>
      <div className="grid grid-cols-2 gap-2">
        <Button variant="secondary" disabled={downloading.startsWith('正在')} onClick={onDownload}>
          <Icon name="download" size={16} />
          下载
        </Button>
        <Button
          variant="secondary"
          title={
            removed
              ? undefined
              : '删除后不再出现在素材中，画布和资产库里的使用不受影响。不再使用的文件可在「设置 → 数据与备份」中清理。'
          }
          disabled={removing}
          onClick={onRemove}
        >
          <Icon name={removed ? 'undo' : 'trash'} size={16} />
          {removed ? '恢复' : '删除'}
        </Button>
      </div>
      {downloading && (
        <p role="status" className="text-xs text-ink-subtle">
          {downloading}
        </p>
      )}
      {placeDisabledReason && (
        <p id={placeReasonId} role="status" className="text-xs text-ink-subtle">
          {placeDisabledReason}
        </p>
      )}
      {placeError && (
        <p role="alert" className="text-xs text-danger">
          {placeError}
        </p>
      )}
      {asset.kind !== 'audio' && (
        <div className="flex gap-2">
          {asset.kind === 'image' && (
            <Select
              className="flex-1"
              aria-label="存为资产类别"
              value={category}
              onChange={setCategory}
              options={[
                { value: 'character', label: '角色' },
                { value: 'scene', label: '场景' },
                { value: 'prop', label: '道具' },
                { value: 'style', label: '风格' },
                { value: 'effect', label: '特效' },
              ]}
            />
          )}
          <Button variant="secondary" className="flex-1" onClick={save}>
            存入资产库
          </Button>
        </div>
      )}
      <section className="flex flex-col gap-2">
        <h4 className="ui-section-title">来源</h4>
        {busy && (
          <p role="status" className="text-xs text-ink-subtle">
            正在读取来源…
          </p>
        )}
        {sources.length ? (
          <div role="list" aria-label="素材来源" className="flex flex-col gap-2">
            {sources.map((source) => {
              const hint = sourceHint(source, sources)
              return (
                <div
                  role="listitem"
                  aria-label={hint ? `${source.label} · ${hint}` : source.label}
                  key={`${source.type}/${source.id}/${source.locator}`}
                  className="rounded-lg bg-surface-2 p-3 text-xs"
                >
                  <span className="line-clamp-2 break-words" title={source.label}>
                    {source.type === 'checkpoint'
                      ? '检查点 · '
                      : source.type === 'library'
                        ? '资产库 · '
                        : ''}
                    {source.label}
                  </span>
                  {hint && (
                    <span
                      className="mt-1 block break-words text-ink-subtle"
                      title={`画布 ${source.canvasId} · 元素 ${source.nodeId}`}
                    >
                      {hint}
                    </span>
                  )}
                  <span className="mt-1 flex items-center gap-2 text-ink-subtle">
                    {source.adopted && <span>采用中</span>}
                    {source.locatable ? (
                      <Button variant="quiet" size="xs" onClick={() => locate(source)}>
                        定位来源
                      </Button>
                    ) : (
                      <span>
                        {source.type === 'job'
                          ? '来源节点已删除'
                          : source.type === 'checkpoint'
                            ? '保存在检查点'
                            : '素材引用'}
                      </span>
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        ) : !busy && !error ? (
          <p className="text-xs text-ink-subtle">未关联到现存项目，文件仍可复用。</p>
        ) : null}
        {cursor && (
          <Button
            aria-label="更多来源"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void load(cursor ?? undefined)}
          >
            {busy ? '读取中…' : '更多来源'}
          </Button>
        )}
        {error && (
          <div role="alert" className="flex flex-col items-start gap-2 text-xs text-danger">
            <p>{error}</p>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void load(retryCursor)}
            >
              {restart ? '重新读取来源' : '重试来源'}
            </Button>
          </div>
        )}
      </section>
    </div>
  )
}

function MediaPreview({ asset, onClose }: { asset: MediaLibraryItem; onClose(): void }) {
  const [scale, setScale] = useState(1)
  return (
    <Modal label="素材预览" onClose={onClose} top isolateKeys size="lg" tall>
      <ModalHeader title={nameOf(asset)} onClose={onClose}>
        {asset.kind === 'image' && (
          <>
            <Button
              variant="secondary"
              aria-label="缩小"
              onClick={() => setScale((s) => Math.max(0.5, s - 0.25))}
            >
              −
            </Button>
            <span className="text-xs tabular-nums">{Math.round(scale * 100)}%</span>
            <Button
              variant="secondary"
              aria-label="放大"
              onClick={() => setScale((s) => Math.min(8, s + 0.25))}
            >
              +
            </Button>
          </>
        )}
      </ModalHeader>
      <div
        role="region"
        aria-label="素材预览区域"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- 滚动预览区需要接收原生方向键。
        tabIndex={0}
        className="ui-scrollbar flex min-h-0 flex-1 overflow-auto bg-canvas p-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        {asset.kind === 'video' ? (
          <MediaPlayer asset={asset} className="m-auto max-h-full max-w-full" />
        ) : (
          <MediaImage
            src={assetUrls.original(asset.id)}
            alt={asset.name}
            retry
            style={{ width: `${scale * 100}%`, maxWidth: 'none' }}
            className="m-auto flex-none object-contain"
          />
        )}
      </div>
    </Modal>
  )
}

/** 缩略图失败不妨碍打开原文件；原图失败时提供显式重试，避免空白预览。 */
function MediaImage({
  src,
  alt,
  className,
  style,
  retry = false,
}: {
  src: string
  alt: string
  className: string
  style?: CSSProperties
  retry?: boolean
}) {
  const [failed, setFailed] = useState(false)
  if (failed)
    return (
      <MediaFailure
        icon="image"
        label={retry ? '素材加载失败' : '缩略图暂不可用'}
        onRetry={retry ? () => setFailed(false) : undefined}
      />
    )
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      className={className}
      style={style}
      onError={() => setFailed(true)}
    />
  )
}

function MediaPlayer({ asset, className }: { asset: MediaLibraryItem; className: string }) {
  const [failed, setFailed] = useState(false)
  const ref = useRef<HTMLMediaElement | null>(null)
  const closing = useOverlayClosing()
  useLayoutEffect(() => {
    const media = ref.current
    if (closing) media?.pause()
    // StrictMode 保留 DOM 重放布局 effect，清理后需恢复当前来源。
    else if (media && !media.getAttribute('src')) media.src = assetUrls.original(asset.id)
    return () => {
      media?.pause()
      media?.removeAttribute('src')
      media?.load()
    }
  }, [asset.id, failed, closing])
  const video = asset.kind === 'video'
  if (failed)
    return (
      <MediaFailure
        icon={video ? 'video' : 'audio'}
        label={video ? '视频加载失败' : '音频加载失败'}
        onRetry={() => {
          if (!closing) setFailed(false)
        }}
      />
    )
  const props = {
    'aria-label': `${asset.name || '未命名素材'} ${video ? '视频' : '音频'}播放器`,
    ref: (media: HTMLMediaElement | null) => {
      ref.current = media
    },
    src: assetUrls.original(asset.id),
    controls: true,
    preload: 'metadata',
    className: video ? `${className} w-full object-contain` : className,
    onError: () => setFailed(true),
  } as const
  // oxlint-disable jsx-a11y/media-has-caption -- 用户素材没有可用字幕轨
  return video ? <video {...props} autoPlay={!closing} /> : <audio {...props} />
  // oxlint-enable jsx-a11y/media-has-caption
}

function MediaFailure({
  icon,
  label,
  onRetry,
}: {
  icon: 'image' | 'video' | 'audio'
  label: string
  onRetry?: () => void
}) {
  return (
    <span
      role={onRetry ? 'alert' : undefined}
      className="flex min-h-24 w-full flex-col items-center justify-center gap-2 p-3 text-sm text-ink-subtle"
    >
      <Icon name={icon} size={24} />
      <span>{label}</span>
      {onRetry && (
        <Button variant="secondary" size="sm" onClick={onRetry}>
          重试加载
        </Button>
      )}
    </span>
  )
}
