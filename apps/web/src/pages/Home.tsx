import { SCRIPT_START } from '../canvas/startQueue'
import type { Project } from '@plein/protocol'
import { Menu } from '@base-ui/react/menu'
import { useQuery } from '@tanstack/react-query'
import { type MouseEvent, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import { cacheProject, invalidateProjects, queryClient, queryKeys } from '../api/query'
import { createBlankProject } from '../features/projects/createBlankProject'
import { navigate, routeHash } from '../router'
import { forgetLocalCache } from '../canvas/localCache'
import { useLibrary } from '../features/library/store'
import { useSession } from '../stores/session'
import { Button } from '../ui/Button'
import { Brand, isPlainClick } from '../ui/Brand'
import { ProjectDirectoryPanel } from '../features/projects/ProjectDirectoryPanel'
import { DeferredPanel } from '../ui/DeferredPanel'
import { confirmDialog } from '../ui/Dialog'
import { prefetchIdle } from '../ui/idle'
import { fullTime, relativeTime } from '../ui/format'
import { Icon, type IconName } from '../ui/icons'
import { InlineTitle } from '../ui/InlineTitle'
import { StaticToast } from '../ui/StaticToast'
import { ThemeToggle } from '../ui/ThemeToggle'
import { EmptyState } from '../ui/EmptyState'
import { useDialogMenu } from '../ui/useDialogMenu'
import { zoomView } from '../ui/viewTransition'
import { useCanvas } from '../stores/canvas'
import { useMediaLibrary } from '../features/media-library/store'
import { useCheckpoints } from '../features/checkpoints/store'
import { HomeAgentTrigger } from '../features/agent/HomeAgentTrigger'
import { useAgent } from '../features/agent/store'
import { preloadEditor } from './EditorLoader'
import { HomeSearch } from './HomeSearch'

/** 快速开始：新建项目并在它的第一张画布上放好对应节点、打开生成器 */
const QUICK_START: Array<{
  /** 要先放好的节点；不给时从「你想拍什么」开始 */
  type?: string
  title: string
  /** 卡片上的一行说明，要短到不被截断 */
  hint: string
  icon: IconName
}> = [
  { title: '从创意开始', hint: '输入一句创意，生成短片', icon: 'video' },
  { type: SCRIPT_START, title: '从剧本开始', hint: '粘贴剧本并拆分镜头', icon: 'pencil' },
  { type: 'plein/image', title: '生成图片', hint: '在画布中创作', icon: 'image' },
]

/** 项目列表：新建、打开（进入最近的画布）、重命名、删除 */
export function Home({ onOpenSettings }: { onOpenSettings(): void }) {
  const notice = useCanvas((s) => s.notice)
  const info = useSession((s) => s.info)
  const signOut = useSession((s) => s.logout)
  const signingOut = useSession((s) => s.signingOut)
  const agentOpen = useAgent((s) => s.open)
  // 回到首页时先显示上次的列表，同时重新拉（在画布里改过的标题、更新时间）
  const list = useQuery({
    queryKey: queryKeys.projects,
    queryFn: api.projects,
    refetchOnMount: 'always',
  })
  const projects = list.data ?? null
  const [error, setError] = useState<string | null>(null)
  const [retryError, setRetryError] = useState<Error | null>(null)
  const [query, setQuery] = useState('')
  const [pickerId, setPickerId] = useState<string | null>(null)
  const [creating, setCreating] = useState<string | null>(null)
  const createPending = useRef(false)
  const openAfterCreate = useRef<{ from: Element } | null>(null)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    // 助手、设置等可以挂在首页之外；新任务接管焦点后不再自动进入刚建的项目。
    const keepCurrentTask = (event: Event) => {
      if (!openAfterCreate.current || !(event.target instanceof Element)) return
      const control = event.target.closest(
        'button, a, input, textarea, select, [contenteditable="true"], [role="button"]',
      )
      if (control && control !== openAfterCreate.current.from) openAfterCreate.current = null
    }
    document.addEventListener('focusin', keepCurrentTask, true)
    document.addEventListener('click', keepCurrentTask, true)
    return () => {
      active.current = false
      document.removeEventListener('focusin', keepCurrentTask, true)
      document.removeEventListener('click', keepCurrentTask, true)
    }
  }, [])
  useEffect(
    () =>
      prefetchIdle([
        () => import('../features/onboarding/Welcome'),
        () => import('./HomeToast'),
        () => import('./HomePackageDialogs'),
      ]),
    [],
  )
  const [scrolled, setScrolled] = useState(false)
  const [directory, setDirectory] = useState<Project | null>(null)
  const [exporting, setExporting] = useState<Project | null>(null)
  const [importing, setImporting] = useState<File | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const listError = list.error ?? retryError
  const reloadProjects = async () => {
    if (list.isFetching) return
    // 首次加载重试会立即清空查询错误；保留提示区直到这次读取结束。
    setRetryError(list.error)
    try {
      await list.refetch({ throwOnError: false })
    } finally {
      setRetryError(null)
    }
  }

  const create = async (from: Element, source: string, start?: string) => {
    if (createPending.current) return
    createPending.current = true
    const intent = { from }
    openAfterCreate.current = intent
    setError(null)
    setCreating(source)
    const shouldOpen = () =>
      active.current &&
      openAfterCreate.current === intent &&
      !document.querySelector('[role="dialog"]:not([data-plein-exiting])')
    try {
      const p = await createBlankProject(start)
      const reportCreated = () =>
        useCanvas.getState().notify(`已创建项目「${p.title}」`, undefined, 'app')
      if (!shouldOpen()) {
        reportCreated()
        return
      }
      const id = p.lastCanvasId
      zoomView(
        'enter',
        () => {
          if (shouldOpen()) navigate({ name: 'canvas', id })
          else reportCreated()
        },
        {
          from,
          shape: from.classList.contains('home-new') ? undefined : 'rect',
        },
      )
    } catch (err) {
      if (shouldOpen()) setError(`创建项目失败：${(err as Error).message}`)
      else
        useCanvas.getState().notify(`创建项目未获确认：${(err as Error).message}`, undefined, 'app')
    } finally {
      // 转场可能被下一次操作取代，其回调未必执行；请求结束时就释放创建入口。
      createPending.current = false
      if (active.current) setCreating(null)
    }
  }
  const rename = async (p: Project, title: string) => {
    cacheProject(await api.renameProject(p.id, title))
    void invalidateProjects()
  }
  const remove = async (p: Project) => {
    // 先记下画布，删完把它们的本机缓存一起清掉
    const canvases = await api.projectCanvases(p.id)
    await api.deleteProject(p.id)
    for (const c of canvases) forgetLocalCache(c.id, info?.syncEpoch)
    queryClient.setQueryData<Project[]>(queryKeys.projects, (items) =>
      items?.filter((item) => item.id !== p.id),
    )
    void invalidateProjects()
  }
  const logout = async () => {
    if (useSession.getState().signingOut) return
    setError(null)
    try {
      await signOut()
    } catch (err) {
      if (active.current) setError(`退出登录失败：${(err as Error).message}`)
      else useCanvas.getState().notify(`退出登录失败：${(err as Error).message}`)
    }
  }

  const q = query.trim().toLowerCase()
  const shown = projects?.filter((p) => !q || p.title.toLowerCase().includes(q)) ?? null
  const pickerProject = projects?.find((p) => p.id === pickerId) ?? null

  return (
    <div
      className="ui-scrollbar h-full overflow-y-auto"
      onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 4)}
    >
      <header data-scrolled={scrolled || undefined} className="home-bar app-drag sticky top-0 z-10">
        {/* 和下面的内容同一条栏宽，Logo 与标题左对齐；红绿灯让位见 .home-col */}
        <div className="home-col mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-3 sm:px-10">
          {/* 和画布顶栏同一套尺寸（44 高的工具条、36 的按钮），只是不带底色；
              -mx 抵掉工具条和按钮的内边距，Logo 与右侧按钮仍和正文左右对齐 */}
          <div className="ui-bar ui-bar-bare -ml-block">
            <Brand compactOnMobile />
          </div>
          <div className="app-actions ui-bar ui-bar-bare -mr-1 max-sm:min-w-0 max-sm:flex-1 max-sm:justify-end">
            <HomeAgentTrigger />
            <Button
              variant="toolbar"
              title="素材"
              onClick={() => useMediaLibrary.getState().show()}
            >
              <Icon name="image" />
              <span className="max-sm:sr-only">素材</span>
            </Button>
            <Button
              onClick={() => useLibrary.getState().show('character')}
              title="资产库：角色、场景、道具、风格、特效、音色"
              variant="toolbar"
            >
              <Icon name="library" />
              <span className="max-sm:sr-only">资产库</span>
            </Button>
            <div className="ui-bar-sep" />
            <ThemeToggle />
            <div className="ui-bar-sep" />
            <Button onClick={onOpenSettings} aria-label="设置" title="设置" variant="toolbar">
              <Icon name="settings" />
            </Button>
            {info?.authRequired && (
              <Button
                onClick={logout}
                title={signingOut ? '正在退出…' : '退出登录'}
                disabled={signingOut}
                aria-busy={signingOut}
                variant="toolbar"
              >
                <Icon name="logout" />
                <span className="max-sm:sr-only">{signingOut ? '正在退出…' : '退出登录'}</span>
              </Button>
            )}
          </div>
        </div>
      </header>

      <main
        data-agent-open={agentOpen || undefined}
        className="home-col home-main mx-auto flex max-w-6xl flex-col px-5 pb-16 sm:px-10"
      >
        <div className="home-heading">
          <div>
            <h1 className="flex items-baseline gap-3 text-2xl font-semibold">
              我的项目
              {projects && projects.length > 0 && (
                <span className="home-project-count">{projects.length}</span>
              )}
            </h1>
          </div>
          <div className="home-heading-actions">
            <Button
              onClick={() => fileInput.current?.click()}
              title="导入从另一台电脑或数据目录导出的 .plein 项目包"
              variant="secondary"
              size="lg"
              className="max-sm:flex-1"
            >
              <Icon name="upload" />
              导入项目包
            </Button>
            <input
              ref={fileInput}
              type="file"
              accept=".plein"
              hidden
              data-testid="project-import-input"
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) setImporting(file)
              }}
            />
            <Button
              onClick={(e) => void create(e.currentTarget, 'header')}
              disabled={!!creating}
              aria-busy={creating === 'header'}
              variant="primary"
              size="lg"
              className="max-sm:flex-1"
            >
              {creating === 'header' ? (
                <span className="ui-spinner size-4" />
              ) : (
                <Icon name="plus" />
              )}
              新建项目
            </Button>
          </div>
        </div>

        <section aria-label="快速开始" className="home-start">
          <div className="home-section-heading">
            <h2 className="home-section-title">快速开始</h2>
          </div>
          <div className="home-quick-grid">
            {QUICK_START.map((q) => (
              <button
                key={q.title}
                type="button"
                disabled={!!creating}
                aria-busy={creating === q.title}
                onClick={(e) => void create(e.currentTarget, q.title, q.type)}
                className="home-quick group"
              >
                <span className="home-quick-icon">
                  {creating === q.title ? (
                    <span className="ui-spinner size-5" />
                  ) : (
                    <Icon name={q.icon} size={20} />
                  )}
                </span>
                <span className="min-w-0 text-left">
                  <span className="block text-sm font-medium text-ink">{q.title}</span>
                  <span className="block truncate text-xs text-ink-subtle">{q.hint}</span>
                </span>
              </button>
            ))}
          </div>
        </section>

        {creating && (
          <p role="status" className="sr-only">
            正在创建项目…
          </p>
        )}
        {error && (
          <p ref={reveal} role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <section aria-label="项目列表" className="home-projects">
          <div className="home-section-heading home-projects-heading">
            <h2 className="home-section-title">{q ? '搜索结果' : '最近项目'}</h2>
            {projects && (projects.length > 0 || query) && (
              <HomeSearch scope="项目" value={query} onChange={setQuery} />
            )}
          </div>
          {listError && (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 text-sm text-danger mb-group"
            >
              <p>
                {projects ? '项目列表刷新失败' : '项目列表加载失败'}：{listError.message}
              </p>
              <Button
                variant="secondary"
                size="sm"
                aria-label="重新加载项目"
                disabled={list.isFetching}
                onClick={() => void reloadProjects()}
              >
                {list.isFetching ? '正在重试…' : '重新加载'}
              </Button>
            </div>
          )}
          {!projects && !listError && (
            <div role="status" className="home-loading">
              <span className="ui-spinner size-4" />
              正在加载项目…
            </div>
          )}
          {shown && (
            <ul className="home-project-grid">
              {shown.map((p) => (
                <ProjectCard
                  key={p.id}
                  project={p}
                  onRename={(t) => rename(p, t)}
                  onExport={() => setExporting(p)}
                  onDirectory={info?.projectDirectories ? () => setDirectory(p) : undefined}
                  onChooseCanvas={() => setPickerId(p.id)}
                  onDelete={() => remove(p)}
                />
              ))}
              {!q && (
                <li>
                  <button
                    type="button"
                    onClick={(e) => void create(e.currentTarget, 'card')}
                    disabled={!!creating}
                    aria-busy={creating === 'card'}
                    className="home-new"
                  >
                    <span className="home-new-icon">
                      {creating === 'card' ? (
                        <span className="ui-spinner size-5" />
                      ) : (
                        <Icon name="plus" size={20} />
                      )}
                    </span>
                    <span className="text-base font-medium text-ink">新建项目</span>
                    <span className="text-xs text-ink-subtle">
                      空白项目，可以写故事，也可以直接用画布
                    </span>
                  </button>
                </li>
              )}
            </ul>
          )}
          {q && shown?.length === 0 && (
            <EmptyState
              icon="search"
              title={`没有名称包含「${query.trim()}」的项目`}
              action={
                <Button variant="secondary" onClick={() => setQuery('')}>
                  清除搜索
                </Button>
              }
            />
          )}
        </section>
      </main>
      <ProjectDirectoryPanel project={directory} onClose={() => setDirectory(null)} />
      <DeferredPanel
        active={!!pickerProject}
        load={() => import('./HomeCanvasPicker').then((m) => m.HomeCanvasPicker)}
        props={{ project: pickerProject, onClose: () => setPickerId(null) }}
        panel={{ name: '画布列表', onClose: () => setPickerId(null) }}
      />
      <DeferredPanel
        active
        load={() => import('../features/onboarding/Welcome').then((m) => m.Welcome)}
        props={{}}
      />
      {/* 画布页留下的提示（如画布已在别处删除，跳回首页时） */}
      <DeferredPanel
        active={!!notice}
        load={() => import('./HomeToast').then((m) => m.HomeToast)}
        props={{ notice }}
        fallback={notice ? <StaticToast>{notice}</StaticToast> : null}
      />
      <DeferredPanel
        active={!!exporting || !!importing}
        load={() => import('./HomePackageDialogs').then((m) => m.HomePackageDialogs)}
        props={{
          exporting,
          importing,
          onCloseExport: () => setExporting(null),
          onCloseImport: () => setImporting(null),
          onImported: (r) => {
            setImporting(null)
            void invalidateProjects()
            if (r.canvasId) navigate({ name: 'canvas', id: r.canvasId })
          },
        }}
        panel={{
          name: '项目包',
          onClose: () => {
            setExporting(null)
            setImporting(null)
          },
        }}
      />
    </div>
  )
}

/**
 * 进度和失败原因在卡片底部；窄屏时底部可能在视口外，出现时滚进视野
 */
const reveal = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'nearest' })

function ProjectCard({
  project: c,
  onRename,
  onExport,
  onDirectory,
  onChooseCanvas,
  onDelete,
}: {
  project: Project
  onRename(title: string): Promise<void>
  onExport(): void
  onDirectory?(): void
  onChooseCanvas(): void
  onDelete(): Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [renameDraft, setRenameDraft] = useState(c.title)
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renameFocus, setRenameFocus] = useState(true)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const deletePending = useRef(false)
  const remove = async () => {
    if (deletePending.current || renaming || editing) return
    deletePending.current = true
    try {
      const ok = await confirmDialog({
        title: `删除项目「${c.title}」？`,
        message: `项目里的 ${c.canvases} 张画布会一并删除；素材文件和资产库里的角色、场景等保留。`,
        confirmLabel: '删除',
        danger: true,
      })
      if (!ok) return
      setDeleteError(null)
      setRenameError(null)
      setDeleting(true)
      await onDelete()
    } catch (err) {
      setDeleteError((err as Error).message)
    } finally {
      deletePending.current = false
      setDeleting(false)
    }
  }
  const finishRename = async (title: string | null) => {
    if (renaming || deleting) return
    setEditing(false)
    setRenameError(null)
    if (!title || title === c.title) return
    setRenameDraft(title)
    setRenaming(true)
    try {
      await onRename(title)
    } catch (err) {
      setRenameError((err as Error).message)
      // 等待期间已去操作其他控件时，恢复草稿不抢走用户当前焦点。
      setRenameFocus(document.activeElement === document.body)
      setEditing(true)
    } finally {
      setRenaming(false)
    }
  }
  const covers = c.covers ?? []
  const href = routeHash({ name: 'project', id: c.id })
  // 有最近画布就直接进去，封面放大成画布；没有画布的项目照旧走打开项目（会先建一张）
  const open = (e: MouseEvent<HTMLAnchorElement>) => {
    if (deleting) {
      e.preventDefault()
      return
    }
    const id = c.lastCanvasId
    if (!id || !isPlainClick(e)) return
    e.preventDefault()
    const from = e.currentTarget.closest('.home-card')?.querySelector('.home-cover')
    zoomView('enter', () => navigate({ name: 'canvas', id }), { from })
  }
  return (
    <li
      className="home-card group"
      data-project={c.id}
      onPointerEnter={() => {
        if (!deleting) void preloadEditor()
      }}
      onPointerDown={() => {
        if (!deleting) void preloadEditor()
      }}
      onFocus={() => {
        if (!deleting) void preloadEditor()
      }}
    >
      <a
        href={href}
        aria-label={`打开项目「${c.title}」`}
        onClick={open}
        onAuxClick={deleting ? (e) => e.preventDefault() : undefined}
        aria-disabled={deleting || undefined}
        className="block"
        draggable={false}
      >
        <Cover covers={covers} empty={c.canvases === 0} />
      </a>
      <div className="home-card-info">
        <div className="min-w-0 flex-1">
          {editing ? (
            <InlineTitle
              value={renameDraft}
              label="项目名称"
              // oxlint-disable-next-line jsx-a11y/no-autofocus -- 明确改名时聚焦；迟到失败不抢占其他控件。
              autoFocus={renameFocus}
              className="-mx-1 h-6 w-full rounded-sm px-1 text-base font-medium"
              onDone={finishRename}
            />
          ) : (
            <a
              href={href}
              onClick={open}
              onAuxClick={deleting ? (e) => e.preventDefault() : undefined}
              aria-disabled={deleting || undefined}
              className="block truncate text-base leading-6 font-medium"
              title={c.title}
              draggable={false}
            >
              {c.title}
            </a>
          )}
          <div className="flex min-h-6 flex-wrap items-center gap-x-tight text-xs text-ink-subtle">
            <span title={fullTime(c.updatedAt)}>{relativeTime(c.updatedAt)}编辑</span>
            <span aria-hidden="true">·</span>
            {c.canvases > 1 ? (
              <button
                type="button"
                className="inline-flex min-h-6 items-center gap-tight rounded-sm text-ink-muted hover:text-ink hover:underline"
                aria-haspopup="dialog"
                aria-label={`选择「${c.title}」的画布，共 ${c.canvases} 张`}
                onClick={onChooseCanvas}
                disabled={deleting}
              >
                {c.canvases} 张画布 <Icon name="chevronDown" size={12} />
              </button>
            ) : (
              <span>{c.canvases} 张画布</span>
            )}
          </div>
          {renaming && (
            <p role="status" className="mt-1 text-xs text-ink-muted">
              正在保存项目名称…
            </p>
          )}
          {deleting && (
            <p ref={reveal} role="status" className="mt-1 text-xs text-ink-muted">
              正在删除项目…
            </p>
          )}
          {renameError && (
            <p role="alert" className="mt-1 break-words text-xs text-danger">
              {renameError}
            </p>
          )}
          {deleteError && (
            <p ref={reveal} role="alert" className="mt-1 break-words text-xs text-danger">
              {deleteError}
            </p>
          )}
        </div>
        <CardMenu
          disabled={deleting || renaming || editing}
          onRename={() => {
            setRenameDraft(c.title)
            setRenameError(null)
            setDeleteError(null)
            setRenameFocus(true)
            setEditing(true)
          }}
          onMedia={() => useMediaLibrary.getState().show({ projectId: c.id })}
          onCheckpoints={() => useCheckpoints.getState().show({ projectId: c.id })}
          onDirectory={onDirectory}
          onExport={onExport}
          onDelete={() => void remove()}
        />
      </div>
    </li>
  )
}

/** 项目操作集中在一个带文字的菜单里，触屏和键盘也能直接找到；删除与其他操作隔开 */
function CardMenu({
  disabled,
  onRename,
  onMedia,
  onCheckpoints,
  onDirectory,
  onExport,
  onDelete,
}: {
  disabled: boolean
  onRename(): void
  onMedia(): void
  onCheckpoints(): void
  onDirectory?(): void
  onExport(): void
  onDelete(): void
}) {
  const menu = useDialogMenu()
  // 重命名后焦点留在名称输入框，不还给菜单按钮
  const keepFocus = useRef(false)
  const items: Array<{ label: string; icon: IconName; run(): void }> = [
    { label: '重命名', icon: 'pencil', run: onRename },
    { label: '项目素材', icon: 'image', run: onMedia },
    { label: '项目检查点', icon: 'history', run: onCheckpoints },
    ...(onDirectory ? [{ label: '项目目录', icon: 'folder' as const, run: onDirectory }] : []),
    { label: '导出项目包', icon: 'download', run: onExport },
  ]
  return (
    <Menu.Root modal={false} open={menu.open} onOpenChange={menu.onOpenChange}>
      <Menu.Trigger
        {...menu.triggerProps}
        disabled={disabled}
        aria-label="更多操作"
        title="更多操作"
        className="ui-btn ui-btn-quiet ui-btn-sm ui-icon-btn home-card-menu"
      >
        <Icon name="more" size={16} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side="bottom"
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className="z-30"
        >
          <Menu.Popup
            aria-label="项目操作"
            finalFocus={() => {
              const keep = keepFocus.current
              keepFocus.current = false
              return !keep
            }}
            className="ui-menu ui-scrollbar max-h-(--available-height) w-44 overflow-y-auto outline-none"
          >
            {items.map((item) => (
              <Menu.Item
                key={item.label}
                onClick={() => {
                  keepFocus.current = item.run === onRename
                  item.run()
                }}
                className="ui-menu-item"
              >
                <Icon name={item.icon} />
                {item.label}
              </Menu.Item>
            ))}
            <div className="ui-sep" />
            <Menu.Item onClick={onDelete} className="ui-menu-item ui-menu-danger">
              <Icon name="trash" />
              删除项目
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

/** 缩略图：项目里最近的 1–4 张生成结果拼成马赛克；没有媒体时画一张示意的空画布 */
function Cover({ covers, empty }: { covers: string[]; empty: boolean }) {
  if (covers.length === 0)
    return (
      <div className="home-cover home-cover-empty">
        <span className="home-cover-sketch" aria-hidden="true">
          <Icon name="frame" size={24} />
        </span>
        <span className="text-xs text-ink-subtle">{empty ? '还没有画布' : '还没有生成图片'}</span>
      </div>
    )
  const layout =
    covers.length === 1
      ? ''
      : covers.length === 2
        ? 'grid-cols-2'
        : covers.length === 3
          ? 'grid-cols-[2fr_1fr] grid-rows-2'
          : 'grid-cols-2 grid-rows-2'
  return (
    <div className={`home-cover grid gap-tight ${layout}`}>
      {covers.map((src, i) => (
        <img
          key={src}
          src={src}
          alt=""
          loading="lazy"
          draggable={false}
          className={`size-full min-h-0 bg-surface-2 object-cover ${covers.length === 3 && i === 0 ? 'row-span-2' : ''}`}
        />
      ))}
    </div>
  )
}
