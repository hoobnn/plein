import { composingKey } from '@plein/canvas-core/keyboard'
import type { Engine } from '@plein/canvas-core'
import { adoptResultManually, isRejectedResult, type PleinDoc } from '@plein/doc'
import { STORYBOARD_TYPE } from '@plein/nodes'
import type { Catalog, GroupInfo, JobInfo, JobList, RecoverJobOptions } from '@plein/protocol'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { m } from 'motion/react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { api } from '../../api/client'
import { queryKeys } from '../../api/query'
import { findNode } from '../../canvas/nodes'
import {
  clock,
  describeActive,
  describeFailure,
  openProviderSettings,
  RUN_STEPS,
  type RunView,
} from '../../canvas/runStatus'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'
import { duration, relativeTime } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { cancelGroup, cancelNode, runNode } from './run'
import {
  BATCH_OUTCOME,
  BATCH_STAGE,
  CANCELED_BY,
  credentialConfirmation,
  describeRecovery,
  recoveryActions,
} from './recovery'
import { useRecoveryRequests } from './recoveryRequests'
import { recoveryEvidence } from './recoveryEvidence'
import { cancelRequestKey, groupCancelRequestKey, useCancelRequests } from './cancelRequests'
import { AnimatePresence, popRightVariants, useOverlayMotion } from '../../ui/motion'
import { EmptyState } from '../../ui/EmptyState'
import { useAgent } from '../agent/store'
import { locateTaskTarget } from './taskNavigation'
import { runRequestKey, useRunRequests } from './runRequests'
import { taskName } from './taskName'

const STATUS: Record<JobInfo['status'], string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
}

const DOT: Record<JobInfo['status'], string> = {
  queued: 'bg-ink-subtle',
  running: 'bg-accent animate-pulse',
  succeeded: 'bg-success',
  failed: 'bg-danger',
  canceled: 'bg-ink-subtle/50',
}

const isActive = (s: string) => s === 'queued' || s === 'running'

/** 有任务在跑时每秒走一次，已用时长和重试倒计时跟着跳 */
function useNow(on: boolean) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [on])
  return now
}

/** 文档里排队或运行中的节点数（工具条角标用，不必请求服务端） */
function countActive(doc: PleinDoc) {
  let n = 0
  for (const el of doc.elements()) if (el.run && isActive(el.run.status)) n++
  return n
}

export function useActiveRuns(engine: Engine | null) {
  return useSyncExternalStore(
    (notify) => engine?.doc.subscribe(notify) ?? (() => {}),
    () => (engine ? countActive(engine.doc) : 0),
  )
}

/** 节点运行状态的指纹：变了就该刷新任务列表 */
function runSignature(doc: PleinDoc) {
  const parts: string[] = []
  for (const el of doc.elements()) if (el.run) parts.push(`${el.id}:${el.run.id}:${el.run.status}`)
  return parts.join('|')
}

/** 名称和目标存在状态只更新界面，不触发任务重新读取。 */
function targetSignature(doc: PleinDoc) {
  return JSON.stringify(Array.from(doc.elements(), (el) => [el.id, el.name]))
}

/** 整组运行显示 Frame 名；运行到此处 / 运行下游显示出发的节点 */
function groupName(g: GroupInfo, doc: PleinDoc, catalog: Catalog | null) {
  const el = doc.get(g.frameId)
  if (g.scope === 'frame') return el?.name ?? '分组框'
  if (g.scope === 'impact')
    return el?.nodeType === STORYBOARD_TYPE
      ? `「${el.name ?? '分镜'}」批量生成`
      : '重新生成受影响的结果'
  const name = el?.name ?? findNode(catalog, el?.nodeType)?.title ?? '节点'
  return g.scope === 'upstream' ? `运行到「${name}」` : `从「${name}」往下`
}

const hasActive = (list: JobList) =>
  list.jobs.some((j) => isActive(j.status)) || list.groups.some((g) => g.status === 'running')

function closeTasks() {
  useCanvas.getState().toggleTasks(false)
  document.querySelector<HTMLButtonElement>('button[aria-label="任务"]')?.focus()
}

function dismissTasksKey(e: KeyboardEvent) {
  if (
    e.key !== 'Escape' ||
    e.defaultPrevented ||
    composingKey(e) ||
    document.querySelector('[role="dialog"]')
  )
    return false
  e.preventDefault()
  closeTasks()
  return true
}

/** 右侧任务面板：整组运行、排队和运行中的任务、最近结束的任务 */
export function Tasks() {
  const open = useCanvas((s) => s.tasks)
  const engine = useCanvas((s) => s.engine)
  const canvasId = useCanvas((s) => s.canvasId)
  const catalog = useCatalog((s) => s.catalog)
  useEffect(() => {
    if (open) useAgent.getState().toggle(false)
  }, [open])
  const sig = useSyncExternalStore(
    (notify) => engine?.doc.subscribe(notify) ?? (() => {}),
    () => (engine ? runSignature(engine.doc) : ''),
  )
  useSyncExternalStore(
    (notify) => engine?.doc.subscribe(notify) ?? (() => {}),
    () => (engine ? targetSignature(engine.doc) : ''),
  )
  // 打开时轮询：有任务在跑时每秒一次，否则慢一点；节点状态变化（sig）时立即刷新
  const query = useQuery({
    queryKey: queryKeys.canvasJobs(canvasId ?? ''),
    queryFn: () => api.canvasJobs(canvasId!),
    enabled: open && !!canvasId,
    staleTime: 0,
    refetchInterval: (q) =>
      !q.state.error && q.state.data && hasActive(q.state.data) ? 1000 : 5000,
    refetchIntervalInBackground: true,
  })
  const list = query.data ?? null
  const error = query.error?.message
  const now = useNow(open && !!list && hasActive(list))
  const refetch = query.refetch
  // oxlint-disable react-hooks/exhaustive-deps -- sig 变化（节点开始、结束）时重新拉取
  useEffect(() => {
    if (open && canvasId) void refetch({ cancelRefetch: false })
  }, [sig, refetch])
  // oxlint-enable react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      dismissTasksKey(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const { active, pending, done, groups, latest } = useMemo(() => {
    const jobs = list?.jobs ?? []
    // 每个节点最近的一次：失败或取消后仍需按恢复状态决定操作，更早的记录只是历史
    const latest = new Set<string>()
    const seen = new Set<string>()
    for (const j of jobs) {
      if (seen.has(j.nodeId)) continue
      seen.add(j.nodeId)
      latest.add(j.id)
    }
    const all = list?.groups ?? []
    const pending: JobInfo[] = []
    const done: JobInfo[] = []
    for (const job of jobs) {
      if (isActive(job.status)) continue
      const r = job.recovery
      if (
        r &&
        !r.dismissed &&
        ['submit_unknown', 'remote_pending', 'fetch_failed'].includes(r.state)
      )
        pending.push(job)
      else done.push(job)
    }
    return {
      active: jobs.filter((j) => isActive(j.status)).reverse(),
      pending,
      done,
      groups: [
        ...all.filter((g) => g.status === 'running'),
        ...all.filter((g) => g.status !== 'running').slice(0, 3),
      ],
      latest,
    }
  }, [list])

  if (!engine) return null
  const doc = engine.doc
  const running = active.filter((j) => j.status === 'running').length

  const nameOf = (j: JobInfo) => taskName(doc, catalog, j.nodeId, j.nodeType)
  const locate = locateTaskTarget

  return (
    <AnimatePresence>
      {open && (
        <Panel
          aria-label="任务"
          onKeyDown={(e) => {
            if (dismissTasksKey(e.nativeEvent)) {
              e.preventDefault()
              e.stopPropagation()
            }
          }}
          className="ui-float ui-pop ui-pop-right ui-motion pointer-events-auto absolute inset-y-16 right-3 z-30 flex w-panel-md flex-col rounded-xl max-compact:left-3 max-compact:w-auto max-compact:max-w-none"
        >
          <header className="flex h-12 flex-none items-center gap-2 border-b border-line pr-2 pl-4">
            <h2 className="text-sm font-semibold">任务</h2>
            {active.length > 0 && (
              <span className="text-xs text-ink-subtle tabular-nums">
                {[
                  running > 0 && `${running} 个运行中`,
                  active.length - running > 0 && `${active.length - running} 个排队`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
            <Button
              aria-label="刷新任务"
              title="刷新任务"
              aria-busy={query.isFetching}
              disabled={query.isFetching}
              variant="quiet"
              iconOnly
              className="ml-auto"
              onClick={() => void refetch({ cancelRefetch: false })}
            >
              {query.isFetching ? <span className="ui-spinner size-3" /> : <Icon name="retry" />}
            </Button>
            <Button
              aria-label="关闭"
              title="关闭（Esc）"
              variant="quiet"
              iconOnly
              onClick={closeTasks}
            >
              <Icon name="x" />
            </Button>
          </header>
          <div className="ui-scrollbar min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {error && (
              <div
                role="alert"
                className="mb-2 flex flex-col gap-2 rounded-md bg-surface-2 px-3 py-2 text-xs"
              >
                <p className="break-words text-danger">
                  {list ? '刷新任务失败' : '读取任务失败'}：{error}
                </p>
                {list && <p className="text-ink-muted">以下仍为上次读取的任务状态。</p>}
                <Button
                  aria-label="重新读取"
                  aria-busy={query.isFetching}
                  disabled={query.isFetching}
                  variant="secondary"
                  size="xs"
                  className="self-start"
                  onClick={() => void refetch({ cancelRefetch: false })}
                >
                  {query.isFetching ? '正在读取…' : '重新读取'}
                </Button>
              </div>
            )}
            {!list ? (
              !error && (
                <p role="status" className="px-2 py-6 text-center text-xs text-ink-subtle">
                  加载任务中…
                </p>
              )
            ) : list.jobs.length === 0 && groups.length === 0 ? (
              <EmptyState
                compact
                icon="tasks"
                title="还没有运行过节点"
                hint="点节点上的「生成」或分组框的「整组运行」后，任务会出现在这里。"
              />
            ) : (
              <>
                {groups.length > 0 && (
                  <Section title="批量运行">
                    {groups.map((g) => (
                      <GroupRow
                        key={g.id}
                        group={g}
                        doc={doc}
                        name={groupName(g, doc, catalog)}
                        now={now}
                        onLocate={() => locate(g.frameId)}
                        nameOf={(id) => taskName(doc, catalog, id)}
                        onLocateNode={locate}
                      />
                    ))}
                  </Section>
                )}
                {[
                  { title: '进行中', jobs: active },
                  { title: '待核查或取回', jobs: pending },
                  { title: '最近', jobs: done },
                ].map(
                  ({ title, jobs }) =>
                    jobs.length > 0 && (
                      <Section key={title} title={title}>
                        {jobs.map((j) => (
                          <JobRow
                            key={j.id}
                            job={j}
                            doc={doc}
                            name={nameOf(j)}
                            now={now}
                            latest={latest.has(j.id)}
                            onLocate={() => locate(j.nodeId)}
                          />
                        ))}
                      </Section>
                    ),
                )}
              </>
            )}
          </div>
        </Panel>
      )}
    </AnimatePresence>
  )
}

/** 面板外框：从右侧滑入，关闭时收回 */
function Panel(props: React.ComponentProps<typeof m.aside>) {
  return <m.aside {...props} {...useOverlayMotion(popRightVariants)} />
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-2">
      <h3 className="ui-menu-label">{title}</h3>
      <ul className="flex flex-col">{children}</ul>
    </section>
  )
}

function RowButton(props: {
  label: string
  onClick: () => void
  children: React.ReactNode
  busy?: boolean
}) {
  return (
    <Button
      title={props.label}
      aria-label={props.label}
      aria-busy={props.busy || undefined}
      disabled={props.busy}
      onClick={props.onClick}
      variant="quiet"
      size="sm"
      iconOnly
      className="shrink-0"
    >
      {props.children}
    </Button>
  )
}

function JobRow(props: {
  job: JobInfo
  doc: PleinDoc
  name: string
  now: number
  /** 是这个节点最近的一次运行 */
  latest: boolean
  onLocate: () => void
}) {
  const { job, doc, now } = props
  const canvasId = useCanvas((s) => s.canvasId)
  const submitting = useRunRequests((s) => s.pending.has(runRequestKey(canvasId, job.nodeId)))
  const canceling = useCancelRequests((s) =>
    s.pending.has(cancelRequestKey(canvasId, job.nodeId, job.id)),
  )
  const el = doc.get(job.nodeId)
  // 运行中的阶段、进度和重试只写在文档里，按当前这次运行读
  const run = el?.run?.id === job.id ? el.run : undefined
  const active = isActive(job.status)
  const view = active ? describeActive(run ?? { ...job, at: job.createdAt }, now) : undefined
  // 失败的错误类别只在文档里（最近一次）；更早的记录只有原话
  const recovery = active ? null : describeRecovery(job)
  // 有恢复提示时由它说明现状和处理，不再重复平台的报错
  const failure =
    job.status === 'failed' && !recovery
      ? describeFailure({ error: job.error, errorCode: run?.errorCode })
      : undefined
  let detail =
    job.status === 'canceled' && job.canceledBy ? CANCELED_BY[job.canceledBy] : STATUS[job.status]
  if (job.status === 'succeeded' && job.recovery?.calls?.length) detail = '部分完成'
  // 不是节点最新一次的失败记录不能再重试（会重放旧输入），说明原因而不是悄悄隐藏按钮
  if ((job.status === 'failed' || job.status === 'canceled') && !props.latest)
    detail += ' · 已有更新的运行'
  // 不到一秒就结束的（多半是一提交就被拒）不写用时
  if (!active && job.startedAt && job.finishedAt && job.finishedAt - job.startedAt >= 1000)
    detail += ` · 用时 ${duration(job.finishedAt - job.startedAt)}`
  if (!active && job.attempts > 1) detail += ` · 第 ${job.attempts} 次尝试`

  const settings = !!failure?.settings && props.latest
  const retry =
    props.latest &&
    !!el &&
    (!el.run?.id || el.run.id === job.id) &&
    (job.status === 'failed' || job.status === 'canceled') &&
    recoveryActions(job.recovery).retry &&
    !isActive(el.run?.status ?? '')

  return (
    <li
      data-job-id={job.id}
      className="group flex items-start gap-block rounded-md px-2 py-2 hover:bg-hover"
    >
      {view ? (
        <span
          className={`ui-spinner mt-1 size-3 shrink-0 ${view.retrying ? 'text-warning' : job.status === 'queued' ? 'text-ink-subtle' : 'text-accent'}`}
        />
      ) : (
        <span className={`mt-related size-2 shrink-0 rounded-full ${DOT[job.status]}`} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <button
            type="button"
            disabled={!el}
            onClick={props.onLocate}
            title={el ? '在画布上定位' : '节点已删除'}
            className={`min-w-0 truncate text-left text-sm ${el ? 'hover:underline' : 'text-ink-subtle line-through'}`}
          >
            {props.name}
          </button>
          <span
            className="ml-auto shrink-0 text-2xs text-ink-subtle tabular-nums"
            title={view?.elapsed !== undefined ? '已用时长' : undefined}
          >
            {view?.elapsed !== undefined
              ? clock(view.elapsed)
              : relativeTime(job.finishedAt ?? job.startedAt ?? job.createdAt, now)}
          </span>
        </div>
        {view ? (
          <ActiveDetail view={view} grouped={!!job.groupId} attempt={run?.attempt} />
        ) : (
          <p
            className={`text-xs text-ink-muted ${failure ? 'line-clamp-3 break-words' : 'truncate'}`}
          >
            {job.groupId && <span className="text-ink-subtle">整组 · </span>}
            {failure ? failure.title : detail}
          </p>
        )}
        {canceling && (
          <p role="status" className="mt-tight text-xs text-ink-muted">
            正在停止任务…
          </p>
        )}
        {submitting && !active && (
          <p role="status" className="mt-tight text-xs text-ink-muted">
            正在提交重试…
          </p>
        )}
        {failure && (
          <>
            {failure.detail && (
              <p className="mt-tight line-clamp-2 text-xs text-ink-subtle" title={failure.detail}>
                {failure.detail}
              </p>
            )}
            <p className="mt-tight text-2xs text-ink-subtle">{detail}</p>
          </>
        )}
        {recovery && job.recovery?.calls?.length
          ? job.recovery.calls.map((call) => {
              const item = {
                ...job,
                recovery: call,
                submissionHistory: job.submissionHistory?.filter(
                  (event) => event.callKey === call.callKey,
                ),
              }
              const view = describeRecovery(item)
              return (
                view && (
                  <RecoveryBlock
                    key={call.callKey}
                    job={item}
                    callKey={call.callKey}
                    view={{ ...view, title: `第 ${call.position} 条 · ${view.title}` }}
                    doc={doc}
                    onLocate={props.onLocate}
                    latest={props.latest}
                  />
                )
              )
            })
          : recovery && (
              <RecoveryBlock
                job={job}
                view={recovery}
                doc={doc}
                onLocate={props.onLocate}
                latest={props.latest}
              />
            )}
        {(settings || retry) && (
          <div className="mt-2 flex flex-wrap gap-1">
            {retry && (
              <Button
                variant="secondary"
                size="xs"
                disabled={submitting}
                aria-busy={submitting || undefined}
                onClick={() => void runNode(job.nodeId, { retryOf: job.id })}
              >
                {submitting ? (
                  <span className="ui-spinner size-3" />
                ) : (
                  <Icon name="retry" size={12} />
                )}
                重试
              </Button>
            )}
            {settings && (
              <Button variant="secondary" size="xs" onClick={openProviderSettings}>
                <Icon name="settings" size={12} />
                打开模型平台设置
              </Button>
            )}
          </div>
        )}
      </div>
      {active && (
        <RowButton
          label="停止"
          busy={canceling}
          onClick={() => void cancelNode(job.nodeId, job.id)}
        >
          {canceling ? <span className="ui-spinner size-3" /> : <Icon name="stop" size={14} />}
        </RowButton>
      )}
    </li>
  )
}

/**
 * 运行中的说明：当前在做什么、调用的平台，下面是四步进度条。
 * 当前这一步知道进度时按进度填满，不知道时一段光来回流动。
 */
function ActiveDetail({
  view,
  grouped,
  attempt,
}: {
  view: RunView
  grouped: boolean
  attempt?: number
}) {
  const tone =
    view.retrying || view.notice
      ? 'text-warning'
      : view.step === undefined || view.step === 2
        ? 'text-accent'
        : 'text-ink-muted'
  return (
    <>
      <p className="flex min-w-0 items-baseline gap-tight text-xs">
        <span className={`shrink-0 font-medium tabular-nums ${tone}`}>{view.label}</span>
        {view.detail && (
          <span className="truncate text-ink-subtle" title={view.detail}>
            {view.detail}
          </span>
        )}
      </p>
      {view.notice && (
        <p role="status" className="mt-1 text-xs text-warning break-words">
          {view.notice}
        </p>
      )}
      {view.step !== undefined ? (
        <ol className="ui-run-steps mt-related" aria-label="进度">
          {RUN_STEPS.map((name, i) => {
            const state = i < view.step! ? 'done' : i === view.step ? 'now' : 'todo'
            const fill = state === 'now' && view.progress !== undefined ? view.progress : undefined
            return (
              <li key={name} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
                <span
                  className="ui-run-step-bar"
                  data-indeterminate={state === 'now' && fill === undefined && !view.retrying}
                >
                  {fill !== undefined && (
                    <i style={{ transform: `scaleX(${Math.min(1, Math.max(0, fill))})` }} />
                  )}
                </span>
                <span className="ui-run-step-label">{name}</span>
              </li>
            )
          })}
        </ol>
      ) : (
        view.elapsed !== undefined && (
          <div className="ui-run-steps mt-related">
            <span className="ui-run-step-bar" data-indeterminate={!view.retrying} />
          </div>
        )
      )}
      {(grouped || (attempt ?? 0) > 1) && (
        <p className="mt-1 text-2xs text-ink-subtle">
          {[grouped && '整组运行', (attempt ?? 0) > 1 && `第 ${attempt} 次尝试`]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
    </>
  )
}

function GroupRow(props: {
  group: GroupInfo
  doc: PleinDoc
  name: string
  now: number
  onLocate: () => void
  nameOf: (id: string) => string
  onLocateNode: (id: string) => void
}) {
  const { group: g, now } = props
  const canvasId = useCanvas((s) => s.canvasId)
  const canceling = useCancelRequests((s) => s.pending.has(groupCancelRequestKey(canvasId, g.id)))
  const exists = props.doc.has(g.frameId)
  const [open, setOpen] = useState(false)
  const s = g.summary
  const detail =
    g.status === 'running'
      ? `运行中 · 共 ${g.total} 个节点`
      : [
          g.status === 'canceled' ? '已停止' : s?.failed ? '已结束' : '已完成',
          s?.succeeded && `${s.succeeded} 个生成`,
          s?.cached && `${s.cached} 个沿用`,
          s?.failed && `${s.failed} 个失败`,
          s?.canceled && `${s.canceled} 个取消`,
          s?.skipped && `${s.skipped} 个跳过`,
          g.review && `${g.review} 个需重新审查`,
        ]
          .filter(Boolean)
          .join(' · ')
  return (
    <li className="flex items-start gap-block rounded-md px-2 py-2 hover:bg-hover">
      <span className="mt-tight shrink-0 text-ink-subtle">
        <Icon name="frame" size={14} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <button
            type="button"
            disabled={!exists}
            onClick={props.onLocate}
            title={exists ? '在画布上定位' : '目标已删除'}
            className={`min-w-0 truncate text-left text-sm ${exists ? 'hover:underline' : 'text-ink-subtle line-through'}`}
          >
            {props.name}
          </button>
          <span className="ml-auto shrink-0 text-2xs text-ink-subtle">
            {relativeTime(g.finishedAt ?? g.createdAt, now)}
          </span>
        </div>
        <p className="truncate text-xs text-ink-muted">{detail}</p>
        {canceling && (
          <p role="status" className="mt-tight text-xs text-ink-muted">
            正在停止整组…
          </p>
        )}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="mt-tight text-2xs text-ink-subtle hover:text-ink hover:underline"
        >
          {open ? '收起批次记录' : '批次记录'}
        </button>
        {open && (
          <BatchItems
            groupId={g.id}
            doc={props.doc}
            nameOf={props.nameOf}
            onLocate={props.onLocateNode}
          />
        )}
      </div>
      {g.status === 'running' && (
        <RowButton label="停止整组" busy={canceling} onClick={() => void cancelGroup(g.id)}>
          {canceling ? <span className="ui-spinner size-3" /> : <Icon name="stop" size={14} />}
        </RowButton>
      )}
    </li>
  )
}

/** 批次快照：启动时定下的每个目标、阶段与结局；待解析的依赖和原因 */
function BatchItems(props: {
  groupId: string
  doc: PleinDoc
  nameOf: (id: string) => string
  onLocate: (id: string) => void
}) {
  const query = useQuery({
    queryKey: queryKeys.groupItems(props.groupId),
    queryFn: () => api.groupItems(props.groupId),
    staleTime: 0,
    refetchInterval: (q) => (q.state.error ? 5000 : 2000),
  })
  return (
    <div className="mt-1 space-y-1">
      <div className="flex justify-end">
        <Button
          aria-label="刷新批次记录"
          aria-busy={query.isFetching}
          disabled={query.isFetching}
          variant="quiet"
          size="xs"
          onClick={() => void query.refetch({ cancelRefetch: false })}
        >
          {query.isFetching ? '正在读取…' : '刷新记录'}
        </Button>
      </div>
      {query.error && (
        <div role="alert" className="space-y-1 rounded bg-surface-2 p-2 text-2xs">
          <p className="break-words text-danger">
            {query.data ? '刷新批次记录失败' : '读取批次记录失败'}：{query.error.message}
          </p>
          {query.data && <p className="text-ink-muted">以下仍为上次读取的批次记录。</p>}
          <Button
            aria-label="重新读取批次记录"
            aria-busy={query.isFetching}
            disabled={query.isFetching}
            variant="secondary"
            size="xs"
            onClick={() => void query.refetch({ cancelRefetch: false })}
          >
            {query.isFetching ? '正在读取…' : '重新读取'}
          </Button>
        </div>
      )}
      {!query.data ? (
        !query.error && (
          <p role="status" className="text-2xs text-ink-subtle">
            加载批次记录中…
          </p>
        )
      ) : !query.data.length ? (
        <p className="text-2xs text-ink-subtle">这次运行没有批次记录</p>
      ) : (
        <ul className="mt-1 flex flex-col gap-tight" aria-label="批次记录">
          {query.data.map((it) => (
            <li key={it.nodeId} className="flex min-w-0 items-baseline gap-tight text-2xs">
              <button
                type="button"
                disabled={!props.doc.has(it.nodeId)}
                title={props.doc.has(it.nodeId) ? '在画布上定位' : '节点已删除'}
                onClick={() => props.onLocate(it.nodeId)}
                className={`min-w-0 truncate text-left ${props.doc.has(it.nodeId) ? 'text-ink-muted hover:underline' : 'text-ink-subtle line-through'}`}
              >
                {props.nameOf(it.nodeId)}
              </button>
              <span className="shrink-0 text-ink-subtle">
                {BATCH_STAGE[it.stage]}
                {it.deps.length > 0 && it.outcome === 'pending' && ` · 等 ${it.deps.length} 个上游`}
              </span>
              <span
                className={`ml-auto shrink-0 ${it.outcome === 'review' || it.outcome === 'failed' ? 'text-warning' : 'text-ink-subtle'}`}
                title={it.reason}
              >
                {BATCH_OUTCOME[it.outcome]}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * 任务的恢复提示与操作：重新获取、人工核查（填任务 ID / 确认未受理后重新提交 / 标记已处理）、
 * 采用待采用的结果、去重新审查
 */
export function RecoveryBlock(props: {
  job: JobInfo
  callKey?: string
  view: NonNullable<ReturnType<typeof describeRecovery>>
  doc: PleinDoc
  onLocate: () => void
  latest: boolean
}) {
  const { job, view, doc } = props
  const r = job.recovery!
  const actions = recoveryActions(r)
  const canvasId = useCanvas((s) => s.canvasId)
  const client = useQueryClient()
  const requestKey = JSON.stringify([canvasId, job.id])
  const busy = useRecoveryRequests((s) => s.pending.has(requestKey))
  const [attach, setAttach] = useState<string | null>(null)
  const attachTrigger = useRef<HTMLButtonElement>(null)
  const attachInput = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const imeKey = useRef(false)
  const restoreAttachFocus = useRef(false)
  const attachOpen = attach !== null
  useLayoutEffect(() => {
    if (attachOpen) attachInput.current?.focus()
    else if (restoreAttachFocus.current) {
      restoreAttachFocus.current = false
      attachTrigger.current?.focus()
    }
  }, [attachOpen])
  const cancelAttach = () => {
    composing.current = false
    imeKey.current = false
    restoreAttachFocus.current = true
    setAttach(null)
  }
  const hasAdvanced = actions.attach || actions.resubmit
  const [advanced, setAdvanced] = useState(false)
  const advancedOpen = hasAdvanced && advanced
  const [confirm, setConfirm] = useState(false)
  const confirmTrigger = useRef<HTMLButtonElement>(null)
  const confirmCancel = useRef<HTMLButtonElement>(null)
  const restoreConfirmFocus = useRef(false)
  useLayoutEffect(() => {
    if (confirm) confirmCancel.current?.focus()
    else if (restoreConfirmFocus.current) {
      restoreConfirmFocus.current = false
      confirmTrigger.current?.focus()
    }
  }, [confirm])
  const cancelConfirm = () => {
    restoreConfirmFocus.current = true
    setConfirm(false)
  }
  const [error, setError] = useState<string | null>(null)
  const el = doc.get(job.nodeId)
  const [copying, setCopying] = useState(false)
  const copyEvidence = async () => {
    if (copying) return
    setCopying(true)
    setError(null)
    try {
      await navigator.clipboard.writeText(recoveryEvidence(job))
      useCanvas.getState().notify('核查信息已复制')
    } catch {
      setError('复制核查信息失败，请重试')
    } finally {
      setCopying(false)
    }
  }
  const act = async (body: RecoverJobOptions) => {
    if (!canvasId || !useRecoveryRequests.getState().begin(requestKey)) return
    setError(null)
    try {
      await api.recoverJob(
        canvasId,
        job.id,
        props.callKey ? { ...body, callKey: props.callKey } : body,
      )
      await client.invalidateQueries({ queryKey: queryKeys.canvasJobs(canvasId) })
      setAttach(null)
      setConfirm(false)
    } catch (err) {
      const message = (err as Error).message
      setError(message)
      const current = useCanvas.getState()
      if (current.canvasId === canvasId) current.notify(message)
    } finally {
      useRecoveryRequests.getState().end(requestKey)
    }
  }
  // 候选可被协作者删除或判废，变化不一定引起任务状态变化。
  const candidate = () => {
    if (r.state !== 'stored' || doc.readOnly) return
    const current = doc.get(job.nodeId)
    const id = r.resultIds?.find((id) =>
      current?.results?.some((result) => result.id === id && result.runId === job.id),
    )
    return id && !isRejectedResult(current, id) ? id : undefined
  }
  const pick = useSyncExternalStore(
    (notify) => (r.state === 'stored' ? doc.subscribe(notify) : () => {}),
    candidate,
  )
  const tone =
    view.tone === 'warning'
      ? 'text-warning'
      : view.tone === 'danger'
        ? 'text-danger'
        : 'text-ink-muted'
  return (
    <div className="mt-1 flex flex-col gap-1" data-testid="job-recovery">
      <p className={`text-xs ${tone}`}>{view.title}</p>
      {view.detail && <p className="text-2xs text-ink-subtle">{view.detail}</p>}
      {job.submissionHistory?.some((e) => e.kind === 'manual_resubmit') && (
        <p className="text-2xs text-ink-subtle">
          保留原未知请求的核查记录；本次成功不代表旧请求已核销。
        </p>
      )}
      {busy && (
        <p role="status" className="text-2xs text-ink-subtle">
          正在处理恢复请求…
        </p>
      )}
      {error && (
        <p role="alert" className="break-words text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        {(['submit_unknown', 'fetch_failed', 'remote_pending'].includes(r.state) ||
          !!job.submissionHistory?.length) && (
          <Button
            size="xs"
            variant="secondary"
            disabled={copying}
            aria-busy={copying}
            onClick={() => void copyEvidence()}
          >
            复制核查信息
          </Button>
        )}
        {actions.refetch && (
          <Button
            size="xs"
            variant="secondary"
            disabled={busy}
            onClick={() => void act({ action: 'refetch' })}
          >
            {r.state === 'submit_unknown' ? '再查一次' : '重新获取'}
          </Button>
        )}
        {actions.dismiss && (
          <Button
            variant="quiet"
            size="xs"
            disabled={busy}
            onClick={() => void act({ action: 'dismiss' })}
          >
            标记已处理
          </Button>
        )}
        {pick && (
          <Button
            key={pick}
            size="xs"
            variant="secondary"
            onClick={() => {
              if (candidate() !== pick || !adoptResultManually(doc, job.nodeId, pick))
                setError('该候选已变化或不可采用，请刷新任务后重新选择')
              if (canvasId)
                void client.invalidateQueries({ queryKey: queryKeys.canvasJobs(canvasId) })
            }}
          >
            采用
          </Button>
        )}
        {actions.review && el && props.latest && (
          <Button size="xs" variant="secondary" onClick={props.onLocate}>
            去审查
          </Button>
        )}
      </div>
      {hasAdvanced && (
        <Button
          variant="quiet"
          size="xs"
          className="self-start"
          aria-expanded={advancedOpen}
          onClick={() => setAdvanced((v) => !v)}
        >
          高级选项
          <Icon name={advancedOpen ? 'chevronUp' : 'chevronDown'} size={12} />
        </Button>
      )}
      {advancedOpen && (
        <div className="flex flex-wrap gap-1" role="group" aria-label="高级选项">
          {actions.attach && attach === null && (
            <Button
              ref={attachTrigger}
              size="xs"
              variant="secondary"
              disabled={busy}
              onClick={() => setAttach('')}
            >
              手动填任务 ID
            </Button>
          )}
          {actions.resubmit && !confirm && (
            <Button
              ref={confirmTrigger}
              size="xs"
              variant="secondary"
              disabled={busy}
              onClick={() => setConfirm(true)}
            >
              {r.credentialLost ? '用当前 Key 重新提交' : '平台上没有这次任务，重新提交'}
            </Button>
          )}
        </div>
      )}
      {attach !== null && (
        <form
          className="flex gap-1"
          onKeyDown={(e) => {
            if (e.defaultPrevented) return
            imeKey.current = composing.current || composingKey(e.nativeEvent)
            if (imeKey.current) {
              e.stopPropagation()
              return
            }
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              if (!busy) cancelAttach()
            }
          }}
          onSubmit={(e) => {
            e.preventDefault()
            if (busy || composing.current || imeKey.current) return
            if (attach.trim()) void act({ action: 'attach', remoteId: attach.trim() })
          }}
        >
          <Input
            ref={attachInput}
            className="h-7 min-w-0 flex-1 text-xs"
            placeholder={`在${r.provider ?? '平台'}后台看到的任务 ID`}
            aria-label="平台任务 ID"
            disabled={busy}
            value={attach}
            onChange={(e) => setAttach(e.target.value)}
            onCompositionStart={() => {
              composing.current = true
            }}
            onCompositionEnd={() => {
              composing.current = false
            }}
            onBlur={() => {
              composing.current = false
              imeKey.current = false
            }}
          />
          <Button type="submit" size="xs" variant="secondary" disabled={busy || !attach.trim()}>
            接着取结果
          </Button>
          <Button variant="quiet" size="xs" disabled={busy} onClick={cancelAttach}>
            取消
          </Button>
        </form>
      )}
      {confirm && (
        <div
          role="group"
          aria-label="重新提交确认"
          className="flex flex-col gap-1 rounded-md bg-hover px-2 py-tight"
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || composingKey(e.nativeEvent)) return
            e.preventDefault()
            e.stopPropagation()
            if (!busy) cancelConfirm()
          }}
        >
          <p className="text-2xs text-ink-muted">
            {credentialConfirmation(r) ??
              `只在确认${r.provider ?? '平台'}上没有这次任务时才重新提交；若平台其实已经在生成，会再生成一次，可能重复扣费。`}
          </p>
          <div className="flex gap-1">
            <Button
              variant="danger"
              size="xs"
              disabled={busy}
              onClick={() =>
                void act({
                  action: 'resubmit',
                  ...(r.credentialLost ? { credentialChange: true as const } : {}),
                })
              }
            >
              重新提交
            </Button>
            <Button
              ref={confirmCancel}
              variant="quiet"
              size="xs"
              disabled={busy}
              onClick={cancelConfirm}
            >
              取消
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
