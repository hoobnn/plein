import { Tooltip } from '@base-ui/react/tooltip'
import type { Engine } from '@plein/canvas-core'
import { type CanvasElement } from '@plein/doc'
import type { InputIssue, PreparedInput } from '@plein/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, api } from '../../api/client'
import { fieldsOf, type NodeInfo } from '../../canvas/nodes'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { useCanvas } from '../../stores/canvas'
import { previewInputKey } from './previewKey'
import { VoiceName } from './VoiceName'

/** 改动后多久重新准备一次实际输入：打字时不逐字请求 */
const DEBOUNCE_MS = 400
/** 服务端还没收到本机改动时自动重读的退避：连接没变也会自己恢复，次数有上限 */
const SYNC_RETRY_BASE_MS = 300
const SYNC_RETRY_MAX_MS = 2000
const SYNC_RETRY_LIMIT = 6

/**
 * 节点的实际输入（服务端准备，不调用付费生成）。
 *
 * 只有在会影响实际输入的文档变化后才防抖重取：移动节点、无关节点、任务进度不打断预览。
 * 读取时带上本机文档同步凭据；服务端还没收到本机改动时是「等同步」而不是「读取失败」，
 * 这份预览也不能用来提交。setData 用于提交时服务端发现输入变了、带回的新结果
 */
export function useInputPreview(
  engine: Engine,
  canvasId: string | null,
  nodeId: string,
  /** 这个节点是否按参考模式发送素材；缺省按核心节点类型判断 */
  referenceMode?: boolean,
) {
  const [data, setData] = useState<PreparedInput | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [syncPending, setSyncPending] = useState(false)
  const requestId = useRef(0)
  const [rev, setRev] = useState(0)
  // 取这份预览时的实际输入摘要；摘要又变了，这份预览就不是当前状态了。
  const dataKey = useRef('')
  // 与预览对应的输入摘要，文档每次变化后重算；无关变化不换代。
  const [key, setKey] = useState(() => previewInputKey(engine, nodeId, { referenceMode }))
  // 记已发起读取的目标；未发请求就被取消的首次计时仍应立即重排（含 StrictMode）。
  const previewTarget = useRef<string | null>(null)
  const activeRequest = useRef<AbortController | null>(null)
  // 连续「服务端还没同步到」的次数与重试计时：追平后自动恢复，失败次数有上限
  const syncAttempts = useRef(0)
  const syncRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const sync = useCanvas((s) => s.sync)
  useEffect(() => {
    const read = () => {
      const next = previewInputKey(engine, nodeId, { referenceMode })
      setKey((current) => (current === next ? current : next))
    }
    read()
    return engine.doc.subscribe(read)
  }, [engine, nodeId, referenceMode])
  useEffect(() => {
    if (!canvasId) {
      previewTarget.current = null
      setLoading(false)
      setError(null)
      setSyncPending(false)
      return
    }
    const target = `${canvasId}:${nodeId}`
    const first = previewTarget.current !== target
    const request = new AbortController()
    activeRequest.current = request
    let live = true
    const id = ++requestId.current
    const current = () => live && id === requestId.current
    // 发起时的实际输入摘要：回来时若已经变了，这份预览一落地就是旧的。
    const asked = key
    setLoading(true)
    setError(null)
    const timer = setTimeout(
      () => {
        if (!current() || request.signal.aborted) return
        previewTarget.current = target
        api
          .nodeInput(canvasId, nodeId, request.signal)
          .then((r) => {
            if (!current()) return
            syncAttempts.current = 0
            clearTimeout(syncRetryTimer.current)
            dataKey.current = asked
            setData(r)
            setSyncPending(false)
          })
          .catch((err: unknown) => {
            if (!current()) return
            // 本机改动还没到服务端：保留旧输入，标明「等同步」，不能当成读取失败
            const pending = err instanceof ApiError && err.code === 'sync_pending'
            setSyncPending(pending)
            setError((err as Error).message)
            if (!pending) return
            // 连接一直在 connected、只是服务端还没追平时，自己退避重试；断线等情况等连接恢复
            syncAttempts.current += 1
            clearTimeout(syncRetryTimer.current)
            if (syncAttempts.current > SYNC_RETRY_LIMIT) return
            const delay = Math.min(
              SYNC_RETRY_BASE_MS * 2 ** (syncAttempts.current - 1),
              SYNC_RETRY_MAX_MS,
            )
            syncRetryTimer.current = setTimeout(() => {
              if (useCanvas.getState().sync === 'connected') setRev((r) => r + 1)
              else syncAttempts.current = 0
            }, delay)
          })
          .finally(() => current() && setLoading(false))
      },
      first ? 0 : DEBOUNCE_MS,
    )
    return () => {
      live = false
      clearTimeout(timer)
      request.abort()
    }
  }, [canvasId, nodeId, key, rev])
  // 同步恢复后重取当前预览：旧预览在同步确认前都不算新鲜。
  // 只在连接「变成」connected 时重读；连接一直正常、只是服务端没追平时交给上面的退避重试，
  // 不能因为 syncPending 刚变 true 就立刻重读，把退避打断。
  const lastSync = useRef(sync)
  useEffect(() => {
    const was = lastSync.current
    lastSync.current = sync
    if (syncPending && sync === 'connected' && was !== 'connected') {
      syncAttempts.current = 0
      setRev((r) => r + 1)
    }
  }, [sync, syncPending])
  // 换了输入重新读：给新的输入一份完整的重试预算
  useEffect(() => {
    syncAttempts.current = 0
  }, [key])
  useEffect(() => () => clearTimeout(syncRetryTimer.current), [])
  // 换画布或节点时不显示上一个对象的结果。
  useEffect(() => {
    setData(null)
    setSyncPending(false)
  }, [canvasId, nodeId])
  const replaceData = useCallback(
    (next: PreparedInput) => {
      // 回执只对应提交时的输入。已继续编辑时保留新一轮预览，不能用旧回执中止它。
      if (next.nodeId !== nodeId || key !== previewInputKey(engine, nodeId, { referenceMode }))
        return
      // 提交的 409 回执比此前发出的预览请求新，尚在路上的响应不能覆盖它。
      requestId.current++
      activeRequest.current?.abort()
      clearTimeout(syncRetryTimer.current)
      dataKey.current = key
      setData(next)
      setError(null)
      setSyncPending(false)
      setLoading(false)
    },
    [engine, nodeId, referenceMode, key],
  )
  const shown = data?.nodeId === nodeId ? data : null
  // 输入摘要变过、或服务端还没收到本机改动时，这份预览都不再是当前输入：
  // 拿旧预览的 inputHash 去提交，服务端会判成输入已变或拒绝提交。
  const stale = !!shown && (dataKey.current !== key || syncPending)
  return {
    data: shown,
    loading,
    stale,
    error,
    syncPending,
    /** 当前实际输入的语义摘要，与准备这份预览时的摘要不同就过期 */
    inputKey: key,
    retry: () => {
      syncAttempts.current = 0
      setRev((r) => r + 1)
    },
    setData: replaceData,
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** 冻结输入里的值转成可读文字；嵌套值展开一层，不显示 [object Object] */
function readableValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  if (Array.isArray(value)) return value.map(readableValue).join('、')
  if (typeof value === 'object')
    return readableRows(value as Record<string, unknown>)
      .map(([k, v]) => `${k} ${v}`)
      .join('；')
  return String(value)
}

/** 引用绑定（referenceNameBinding:* 等）是内部身份记录，不是用户可调的生成参数。 */
function isReferenceBindingKey(key: string) {
  return (
    key === 'referenceBindings' ||
    key.startsWith('referenceNameBinding:') ||
    key.startsWith('referenceBinding:') ||
    /^(image|video|audio)[1-9]\d*(?::|$)/.test(key)
  )
}

/** 只展开一层键值：再多就把可读性也丢了 */
function readableRows(record: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(record)
    .filter(([, value]) => value !== undefined && value !== '')
    .slice(0, 16)
    .map(([key, value]) => [key, readableValue(value)])
}

/** 提示和阻断给人看的文案；同一条提示可能按引用记了多次，只显示一次 */
export function issueText(issues: InputIssue[]) {
  return [...new Set(issues.map((i) => i.message))]
}

/** 摘要一行：模型、参考图张数、降级和阻断数 */
function previewSummary(p: PreparedInput) {
  const refs =
    p.sent?.length ??
    Object.values(p.inputs)
      .flat()
      .filter((v) => v.type === 'image').length
  const local = p.nodeType === 'plein/sequence' || p.nodeType === 'plein/animatic'
  const parts = [
    p.model ? `${p.model.title}${p.model.auto ? '（自动）' : ''}` : local ? '本地处理' : '未选模型',
  ]
  if (p.model)
    parts.push(p.price ? `配置估算 ${p.price.amount} ${p.price.currency} / 次` : '价格未知')
  if (p.prompt !== undefined)
    parts.push(
      `最终提示词 ${p.prompt.length}${p.promptLimit === undefined ? '' : ` / ${p.promptLimit}`} 字符`,
    )
  if (refs) parts.push(`${refs} 张参考图`)
  const values = Object.values(p.inputs).flat()
  const videos = values.filter((value) => value.type === 'video').length
  const audios = values.filter((value) => value.type === 'audio').length
  if (videos) parts.push(`${videos} 段参考视频`)
  if (audios) parts.push(`${audios} 段参考音频`)
  const list = parts.map((part, index) => (
    <span key={part}>
      {index > 0 && ' · '}
      {part}
      {index === 1 && p.prompt !== undefined && (
        <Tooltip.Root>
          <Tooltip.Trigger
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- 说明标记需可聚焦，避免在展开按钮中嵌套 button。
            render={<span role="note" tabIndex={0} />}
            aria-label="提示词字符说明"
            className="ml-1 inline-flex align-middle text-ink-subtle outline-none focus-visible:ring-2 focus-visible:ring-accent"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <Icon name="info" size={12} />
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Positioner sideOffset={6} className="z-80">
              <Tooltip.Popup role="tooltip" className="ui-tooltip max-w-(--menu-w-lg) break-words">
                最终提示词包含自动生成的素材说明、节点正文、上游文本及分隔符，按字符计数；不会自动追加引用卡片的文字设定。
                {p.promptLimit !== undefined && `合计不得超过 ${p.promptLimit} 字符。`}
              </Tooltip.Popup>
            </Tooltip.Positioner>
          </Tooltip.Portal>
        </Tooltip.Root>
      )}
    </span>
  ))
  return p.voice?.voiceId ? (
    <>
      {list} · 音色 <VoiceName voice={p.voice} />
    </>
  ) : (
    list
  )
}

/**
 * 生成前的实际输入：最终提示词、送入的参考图及顺序、每个 @ 引用的用法与原因、模型与有效参数。
 * 引用可设为必需：必需参考先占名额，缺图或放不下时不提交。
 */
export function InputPreview({
  node,
  data,
  loading,
  error,
  syncPending = false,
  onRetry,
}: {
  engine: Engine
  el: CanvasElement
  node: NodeInfo
  data: PreparedInput | null
  loading: boolean
  error: string | null
  /** 本机改动还没同步到服务端：这份输入既不是读取失败，也不能用来提交 */
  syncPending?: boolean
  onRetry(): void
}) {
  const [open, setOpen] = useState(false)
  const status = syncPending ? (
    <div role="status" className="flex items-start gap-2 text-xs text-warning">
      <p className="min-w-0 flex-1">
        本机改动还没有同步到服务端，正在等同步完成；下面是上次读取的输入，暂不能生成。
      </p>
      <Button variant="secondary" size="xs" className="flex-none" onClick={onRetry}>
        重新读取
      </Button>
    </div>
  ) : error ? (
    <div role="alert" className="flex items-start gap-2 text-xs text-warning">
      <p className="min-w-0 flex-1">
        读取实际输入失败：{error}。
        {data ? '下面是上次读取的输入，尚未确认当前状态。' : '尚未取得实际输入。'}
      </p>
      <Button variant="secondary" size="xs" className="flex-none" onClick={onRetry}>
        重新读取实际输入
      </Button>
    </div>
  ) : loading ? (
    <p role="status" className="text-xs text-ink-subtle">
      {data ? '正在更新实际输入，下面暂时显示上次读取的输入。' : '正在读取实际输入…'}
    </p>
  ) : null
  if (!data)
    return status ? (
      <div className="plein-input-preview" data-testid="input-preview" aria-busy={loading}>
        {status}
      </div>
    ) : null
  const fields = new Map(fieldsOf(node))
  const params = Object.entries(data.params).filter(
    ([k, v]) =>
      k !== 'model' && !isReferenceBindingKey(k) && v !== '' && v !== undefined && !isRecord(v),
  )
  // 选项、模型参数这类嵌套值不能藏起来，也不能显示成 [object Object]
  const nested = Object.entries(data.params)
    .filter(([k, v]) => k !== 'model' && !isReferenceBindingKey(k) && isRecord(v))
    .map(([k, v]) => {
      const record = v as Record<string, unknown>
      // 模型选项按平台分层（每个模型一份）：只展开实际用的那个
      const own =
        k === 'options' && data.model?.ref && isRecord(record[data.model.ref])
          ? (record[data.model.ref] as Record<string, unknown>)
          : record
      return { key: k, rows: readableRows(own) }
    })
    .filter((entry) => entry.rows.length > 0)
  const issues = data.blocked.length + data.notices.length

  return (
    <div
      className="plein-input-preview"
      data-testid="input-preview"
      aria-busy={loading}
      role="group"
      aria-label="实际输入"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open || e.defaultPrevented) return
        e.stopPropagation()
        setOpen(false)
      }}
    >
      {/* 已有上次的输入时，更新只在开关上转圈；整句说明留给读屏，不把底栏顶高又弹回 */}
      {loading && !error && !syncPending ? <div className="sr-only">{status}</div> : status}
      <Button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        variant="quiet"
        size="sm"
        className="plein-input-preview-toggle w-full"
      >
        <span className="flex-none">实际输入</span>
        <span className="truncate text-ink-subtle">{previewSummary(data)}</span>
        {!loading && !error && data.blocked.length > 0 ? (
          <span className="ui-tag ui-tag-danger">不会提交</span>
        ) : (
          issues > 0 && <span className="ui-tag ui-tag-warning">{issues} 条提示</span>
        )}
        {loading && <span className="ui-spinner size-3" aria-label="更新中" />}
        <span className={`ml-auto flex-none transition-transform ${open ? 'rotate-180' : ''}`}>
          <Icon name="chevronDown" size={14} />
        </span>
      </Button>
      {open && (
        <div className="plein-input-preview-details ui-scrollbar text-xs">
          {!loading && !error && data.blocked.length > 0 && (
            <ul
              role="alert"
              className="plein-input-preview-wide space-y-1 text-danger [overflow-wrap:anywhere]"
            >
              {issueText(data.blocked).map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          )}
          <div className="plein-input-preview-main">
            {data.model && (
              <section className="flex items-center gap-2">
                <h4 className="ui-section-title">费用</h4>
                <span className="ui-chip h-auto min-h-(--h-xs) py-tight tabular-nums">
                  {data.price
                    ? `配置估算 ${data.price.amount} ${data.price.currency} / 次`
                    : '价格未知'}
                </span>
                <span className="text-2xs text-ink-subtle">实际扣费以平台账单为准</span>
              </section>
            )}
            {data.prompt && (
              <section data-main className="flex min-w-0 flex-col gap-tight">
                <h4 className="ui-section-title flex items-center gap-2">
                  最终提示词
                  <Button
                    variant="quiet"
                    size="xs"
                    className="ml-auto"
                    aria-label="复制最终提示词"
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(data.prompt ?? '')
                        .then(() => useCanvas.getState().notify('最终提示词已复制'))
                        .catch(() => useCanvas.getState().notify('复制失败，请手动选中复制'))
                    }}
                  >
                    <Icon name="copy" size={12} />
                    复制
                  </Button>
                </h4>
                <p
                  data-testid="final-prompt"
                  className="ui-scrollbar max-h-40 overflow-y-auto rounded-md bg-surface-2 px-related py-2 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]"
                >
                  {data.prompt}
                </p>
              </section>
            )}
            {(params.length > 0 || nested.length > 0 || data.voice) && (
              <section className="flex min-w-0 flex-wrap items-center gap-tight">
                <h4 className="ui-section-title mr-1">有效参数</h4>
                {data.voice && (
                  <span className="ui-chip h-auto max-w-full min-h-(--h-xs) py-tight">
                    <span className="ui-scrollbar min-w-0 max-h-24 overflow-y-auto whitespace-pre-wrap break-all">
                      音色 <VoiceName voice={data.voice} />
                    </span>
                  </span>
                )}
                {params.map(([k, v]) => (
                  <span key={k} className="ui-chip h-auto max-w-full min-h-(--h-xs) py-tight">
                    <span className="ui-scrollbar min-w-0 max-h-24 overflow-y-auto whitespace-pre-wrap break-all">
                      {fields.get(k)?.title ?? k}{' '}
                      {fields.get(k)?.labels?.[String(v)] ??
                        (k === 'duration' && v === -1
                          ? '自动'
                          : typeof v === 'boolean'
                            ? v
                              ? '开启'
                              : '关闭'
                            : readableValue(v))}
                    </span>
                  </span>
                ))}
                {nested.map(({ key, rows }) => (
                  <details
                    key={key}
                    className="w-full rounded-md bg-surface-2 px-related py-tight text-ink-subtle"
                  >
                    <summary className="cursor-pointer text-ink">
                      {fields.get(key)?.title ?? key}
                      <span className="ml-1">（{rows.length} 项）</span>
                    </summary>
                    <dl className="mt-1 flex flex-col gap-tight">
                      {rows.map(([label, value]) => (
                        <div key={label} className="flex min-w-0 gap-2">
                          <dt className="flex-none text-ink-subtle">{label}</dt>
                          <dd className="min-w-0 break-all text-ink">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                ))}
              </section>
            )}
          </div>
          {data.notices.length > 0 && (
            <ul className="plein-input-preview-wide flex flex-col gap-1 text-ink-subtle">
              {issueText(data.notices).map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
