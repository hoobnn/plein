import type { Canvas, Project } from '@plein/protocol'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../../api/client'
import {
  cacheCanvas,
  cacheProject,
  directoryOptions,
  invalidateProjects,
  queryClient,
  queryKeys,
} from '../../api/query'
import { navigate } from '../../router'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { confirmDialog, promptDialog } from '../../ui/Dialog'
import { Icon } from '../../ui/icons'
import { Popover } from '../../ui/Popover'
import { relativeTime } from '../../ui/format'
import { AnimatePresence } from '../../ui/motion'
import { forgetLocalCache } from '../../canvas/localCache'
import { useSession } from '../../stores/session'
import { ProjectDirectoryPanel } from './ProjectDirectoryPanel'
import { ProjectTitle } from './ProjectTitle'

const fail = (err: unknown) => useCanvas.getState().notify((err as Error).message)

/** 同一画布离开再返回也是新会话，旧请求只完成数据更新，不再接管导航。 */
const captureCanvasVisit = (canvasId: string) => {
  const engine = useCanvas.getState().engine
  return () => {
    const current = useCanvas.getState()
    return current.canvasId === canvasId && current.engine === engine
  }
}

/**
 * 页头的「项目 / 画布 ▾」：
 * 点项目名打开改名窗口；画布下拉里切换同项目的其他画布、新建、改名、删除当前画布。
 */
export function ProjectSwitcher({ canvas }: { canvas: Canvas }) {
  // 侧栏展开收起、切故事板时会换位置重新挂载，查询缓存里有上次读到的，项目名不会闪成「…」
  const projectQuery = useQuery({
    queryKey: queryKeys.project(canvas.projectId),
    queryFn: () => api.project(canvas.projectId),
  })
  const project = projectQuery.data ?? null
  const canvasList = useQuery({
    queryKey: queryKeys.projectCanvases(canvas.projectId),
    queryFn: () => api.projectCanvases(canvas.projectId),
  })
  const canvases = canvasList.data ?? []
  const canSetDirectory = useSession((s) => s.info?.projectDirectories)
  const [directory, setDirectory] = useState<Project | null>(null)
  const location = useQuery({
    ...directoryOptions(canvas.projectId),
    enabled: !!canSetDirectory && directory?.id !== canvas.projectId,
  })
  const directoryError = canSetDirectory && location.data?.error
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  // 菜单里的第二页：选择要移到的项目
  const [moving, setMoving] = useState(false)
  const projectList = useQuery({
    queryKey: queryKeys.projects,
    queryFn: () => api.projects(),
    enabled: moving,
  })
  const [retryError, setRetryError] = useState<Error | null>(null)
  const listError = canvasList.error ?? retryError
  const loadCanvases = async () => {
    if (canvasList.isFetching) return
    setRetryError(canvasList.error)
    try {
      await canvasList.refetch({ throwOnError: false })
    } finally {
      setRetryError(null)
    }
  }
  /** 同名画布按创建先后编号，不把内部 ID 露给用户 */
  const suffixFor = (item: Canvas) => {
    const same = canvases
      .filter((other) => other.title === item.title)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    return same.length > 1 ? `第 ${same.indexOf(item) + 1} 张` : ''
  }

  const close = () => {
    setAnchor(null)
    setMoving(false)
  }
  const renameProject = async () => {
    const target = project
    if (!target) return
    const isCurrent = captureCanvasVisit(canvas.id)
    close()
    await promptDialog({
      title: '重命名项目',
      defaultValue: target.title,
      placeholder: '项目名称',
      maxLength: 200,
      confirmLabel: '保存',
      onConfirm: async (title) => {
        if (!isCurrent()) throw new Error('画布已切换，请关闭窗口后重新操作')
        if (title === target.title) return
        cacheProject(await api.renameProject(target.id, title))
        void invalidateProjects()
      },
    })
  }
  const addCanvas = async () => {
    const isCurrent = captureCanvasVisit(canvas.id)
    close()
    let dialogActive = true
    await promptDialog({
      title: '新建画布',
      message: `建在项目「${project?.title ?? ''}」下，可以和其他画布共用资产库里的角色、场景`,
      defaultValue: `画布 ${canvases.length + 1}`,
      placeholder: '画布名称',
      maxLength: 200,
      confirmLabel: '新建',
      onConfirm: async (title) => {
        if (!isCurrent()) throw new Error('画布已切换，请关闭窗口后重新操作')
        const created = await api.createCanvas(canvas.projectId, title)
        void invalidateProjects()
        // 主动关闭等待窗口后，创建仍完成，但不再接管用户当前的画布或新输入框。
        if (dialogActive && isCurrent()) navigate({ name: 'canvas', id: created.id })
      },
    })
    dialogActive = false
  }
  const renameCanvas = async () => {
    const isCurrent = captureCanvasVisit(canvas.id)
    close()
    await promptDialog({
      title: '重命名画布',
      defaultValue: canvas.title,
      placeholder: '画布名称',
      maxLength: 200,
      confirmLabel: '保存',
      onConfirm: async (title) => {
        if (!isCurrent()) throw new Error('画布已切换，请关闭窗口后重新操作')
        if (title === canvas.title) return
        await cacheCanvas(await api.renameCanvas(canvas.id, title))
        void invalidateProjects()
      },
    })
  }
  const duplicateCurrent = async () => {
    const isCurrent = captureCanvasVisit(canvas.id)
    close()
    try {
      const copy = await api.duplicateCanvas(canvas.id)
      void invalidateProjects()
      useCanvas.getState().notify(`已复制为「${copy.title}」`)
      if (isCurrent()) navigate({ name: 'canvas', id: copy.id })
    } catch (err) {
      if (isCurrent()) fail(err)
    }
  }
  const moveTo = async (target: Project) => {
    const isCurrent = captureCanvasVisit(canvas.id)
    close()
    try {
      await cacheCanvas(await api.moveCanvas(canvas.id, target.id))
      void invalidateProjects()
      useCanvas.getState().notify(`已移到项目「${target.title}」`, {
        label: '撤销',
        run: () =>
          void (async () => {
            try {
              await cacheCanvas(await api.moveCanvas(canvas.id, canvas.projectId))
              void invalidateProjects()
            } catch (err) {
              fail(err)
            }
          })(),
      })
    } catch (err) {
      if (isCurrent()) fail(err)
    }
  }
  const removeCanvas = async () => {
    const isCurrent = captureCanvasVisit(canvas.id)
    close()
    const ok = await confirmDialog({
      title: `删除画布「${canvas.title}」？`,
      message: '画布内容会一并删除，素材文件和资产库保留。',
      confirmLabel: '删除',
      danger: true,
    })
    if (!ok || !isCurrent()) return
    try {
      await api.deleteCanvas(canvas.id)
      forgetLocalCache(canvas.id)
      void invalidateProjects()
    } catch (err) {
      if (isCurrent()) fail(err)
      return
    }
    // 已回到原画布时仍需离开刚被删除的文档；停留在其他画布则保持当前位置。
    if (!isCurrent()) return
    // 删除后重拉一次清单再选下一张：列表可能已被其他客户端更新，别把用户送回首页。
    // 复用查询层的刷新（invalidateProjects 已把画布清单标为待重拉）：不另发重复读取。
    let others: Canvas[]
    try {
      const fresh = (await canvasList.refetch({ throwOnError: false })).data ?? canvases
      others = fresh.filter((c) => c.id !== canvas.id)
    } catch {
      // 清单读取失败时退回查询缓存里上一次已知的清单
      const cached =
        queryClient.getQueryData<Canvas[]>(queryKeys.projectCanvases(canvas.projectId)) ?? canvases
      others = cached.filter((c) => c.id !== canvas.id)
    }
    // 清单读取期间用户可能已切走或换到新会话：迟到结果只完成数据更新，不再接管导航
    if (!isCurrent()) return
    const next = others[0]
    navigate(next ? { name: 'canvas', id: next.id } : { name: 'home' }, {
      replace: true,
      // 画布已经删除了：不需要再问要不要保存
      force: true,
    })
  }

  return (
    <>
      <ProjectTitle
        key={canvas.projectId}
        query={projectQuery}
        onRename={() => void renameProject()}
      />
      <span className="text-ink-subtle" aria-hidden="true">
        /
      </span>
      <Button
        aria-expanded={!!anchor}
        aria-label="切换画布"
        title={directoryError ? '项目目录未同步，点开「项目目录」查看原因' : '切换、新建画布'}
        onClick={(e) => {
          if (anchor) return close()
          setAnchor(e.currentTarget)
          void loadCanvases()
        }}
        variant="toolbar"
        className="max-w-52 gap-1 font-medium text-ink"
      >
        <span className="truncate">{canvas.title}</span>
        {directoryError ? (
          <span className="text-warning" role="status" aria-label="项目目录未同步">
            <Icon name="warning" size={14} />
          </span>
        ) : (
          <Icon name="chevronDown" size={14} />
        )}
      </Button>
      <AnimatePresence>
        {anchor && (
          <Popover anchor={anchor} onClose={close} label="画布" width={280} placement="below">
            {moving ? (
              <>
                <Button onClick={() => setMoving(false)} variant="menu">
                  <Icon name="chevronLeft" size={14} />
                  移动到项目
                </Button>
                <div className="ui-sep" />
                {projectList.isFetching && !projectList.data && (
                  <p role="status" className="px-3 py-2 text-xs text-ink-subtle">
                    正在加载项目…
                  </p>
                )}
                {projectList.error && (
                  <p role="alert" className="px-3 py-2 text-xs text-danger">
                    项目列表加载失败：{projectList.error.message}
                  </p>
                )}
                <div className="ui-scrollbar max-h-72 overflow-y-auto">
                  {(projectList.data ?? [])
                    .filter((p) => p.id !== canvas.projectId)
                    .map((p) => (
                      <Button
                        key={p.id}
                        title={p.title}
                        onClick={() => void moveTo(p)}
                        variant="menu"
                      >
                        <Icon name="folder" size={14} />
                        <span className="flex-1 truncate">{p.title}</span>
                        <span aria-hidden="true" className="shrink-0 text-xs text-ink-subtle">
                          {relativeTime(p.updatedAt)}
                        </span>
                      </Button>
                    ))}
                </div>
                {projectList.data && projectList.data.length <= 1 && (
                  <p className="px-3 py-2 text-xs text-ink-subtle">没有其他项目可移动</p>
                )}
              </>
            ) : (
              <>
                <div className="ui-menu-label">画布</div>
                {canvasList.isFetching && !listError && (
                  <p role="status" className="px-3 py-2 text-xs text-ink-subtle">
                    {canvasList.data ? '正在刷新画布…' : '正在加载画布…'}
                  </p>
                )}
                {listError && (
                  <div role="alert" className="flex flex-col gap-2 px-3 py-2 text-xs text-danger">
                    <p className="break-words">
                      {canvasList.data ? '画布列表刷新失败' : '画布列表加载失败'}：
                      {listError.message}
                    </p>
                    <Button
                      variant="secondary"
                      size="sm"
                      className="self-start"
                      aria-label="重新加载画布"
                      disabled={canvasList.isFetching}
                      onClick={() => void loadCanvases()}
                    >
                      {canvasList.isFetching ? '正在重试…' : '重新加载'}
                    </Button>
                  </div>
                )}
                {!canvasList.isFetching && !listError && canvasList.data && !canvases.length && (
                  <p className="px-3 py-2 text-xs text-ink-subtle">
                    暂无可切换的画布，可新建画布后继续。
                  </p>
                )}
                <div className="ui-scrollbar max-h-72 overflow-y-auto">
                  {canvases.map((c) => {
                    const suffix = suffixFor(c)
                    const label = suffix ? `${c.title} · ${suffix}` : c.title
                    return (
                      <Button
                        key={c.id}
                        aria-label={label}
                        title={label}
                        aria-current={c.id === canvas.id || undefined}
                        onClick={() => {
                          close()
                          if (c.id !== canvas.id) navigate({ name: 'canvas', id: c.id })
                        }}
                        variant="menu"
                      >
                        <span className="flex-1 truncate">{c.title}</span>
                        {suffix && (
                          <span aria-hidden="true" className="shrink-0 text-xs text-ink-subtle">
                            {suffix}
                          </span>
                        )}
                        {c.id === canvas.id ? (
                          <Icon name="check" size={14} />
                        ) : (
                          <span aria-hidden="true" className="shrink-0 text-xs text-ink-subtle">
                            {relativeTime(c.updatedAt)}
                          </span>
                        )}
                      </Button>
                    )
                  })}
                </div>
                <div className="ui-sep" />
                <div className="flex flex-col">
                  <Button onClick={() => void addCanvas()} variant="menu">
                    <Icon name="plus" size={14} />
                    新建画布
                  </Button>
                  <Button onClick={() => void renameCanvas()} variant="menu">
                    <Icon name="pencil" size={14} />
                    重命名当前画布
                  </Button>
                  <Button onClick={() => void duplicateCurrent()} variant="menu">
                    <Icon name="copy" size={14} />
                    复制当前画布
                  </Button>
                  <Button onClick={() => setMoving(true)} variant="menu">
                    <Icon name="folder" size={14} />
                    移动到…
                  </Button>
                  <Button
                    onClick={() => void removeCanvas()}
                    variant="menu"
                    className="ui-menu-danger"
                  >
                    <Icon name="trash" size={14} />
                    删除当前画布
                  </Button>
                </div>
                {canSetDirectory && project && (
                  <>
                    <div className="ui-sep" />
                    <Button
                      variant="menu"
                      aria-label="项目目录"
                      onClick={() => {
                        close()
                        setDirectory(project)
                      }}
                    >
                      <Icon name="folder" size={14} />
                      项目目录
                      {directoryError && (
                        <span className="ml-auto text-xs text-warning">未同步</span>
                      )}
                    </Button>
                  </>
                )}
              </>
            )}
          </Popover>
        )}
      </AnimatePresence>
      <ProjectDirectoryPanel
        project={directory?.id === canvas.projectId ? directory : null}
        onClose={() => setDirectory(null)}
      />
    </>
  )
}
