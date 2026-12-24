import { useQuery } from '@tanstack/react-query'
import {
  EXTERNAL_MCP_SCOPES,
  mcpClientConfig,
  type McpClient,
  type ExternalMcpScope,
  type ExternalMcpStatus,
} from '@plein/protocol'
import { useEffect, useId, useState } from 'react'
import { api } from '../../api/client'
import { queryClient, queryKeys } from '../../api/query'
import { Button } from '../../ui/Button'
import { Checkbox } from '../../ui/Checkbox'
import { confirmDialog } from '../../ui/Dialog'
import { fullTime, relativeTime } from '../../ui/format'
import { Input } from '../../ui/Input'
import { Icon } from '../../ui/icons'
import { Segmented } from '../../ui/Segmented'

const CLIENTS: Array<{ value: McpClient; label: string }> = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'json', label: 'Cursor 等' },
  { value: 'claude-desktop', label: 'Claude Desktop' },
]

const SCOPE_LABELS: Record<ExternalMcpScope, { label: string; hint: string }> = {
  read: { label: '读取', hint: '查看画布、元素、结果' },
  edit: { label: '编辑', hint: '新建、修改、连线、整理' },
  run: { label: '运行', hint: '调用模型生成，会产生费用' },
  destructive: { label: '删除、覆盖和发布', hint: '删除元素、结果或检查点，覆盖或发布到外部画布' },
}

/** 对外开放 MCP：生成令牌，给 Claude Code、Cursor、Claude Desktop 一段能直接贴的配置 */
export function ExternalMcp() {
  const {
    data: status,
    error: loadError,
    isFetching,
    refetch,
  } = useQuery({ queryKey: queryKeys.mcpExternal, queryFn: api.externalMcp })
  /** 刚生成的令牌：只在这里显示一次 */
  const [issued, setIssued] = useState<{ id: string; secret: string } | null>(null)
  const token = issued?.secret
  const [client, setClient] = useState<McpClient>('claude-code')
  const [busy, setBusy] = useState(false)
  const [copiedText, setCopiedText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('Claude')
  const [scopes, setScopes] = useState<ExternalMcpScope[]>(['read', 'edit', 'run'])
  const canRun = scopes.includes('run')
  const field = useId()
  const [dailyRunLimit, setDailyRunLimit] = useState('')
  useEffect(() => {
    if (copiedText === null) return
    const timer = setTimeout(() => setCopiedText(null), 1500)
    return () => clearTimeout(timer)
  }, [copiedText])
  const url = `${window.location.origin}/mcp`

  const issue = async () => {
    setBusy(true)
    setError(null)
    try {
      const limit = Number.parseInt(dailyRunLimit, 10)
      const created = await api.issueExternalMcp({
        name: name.trim() || undefined,
        scopes,
        ...(canRun && limit > 0 ? { dailyRunLimit: limit } : {}),
      })
      await queryClient.cancelQueries({ queryKey: queryKeys.mcpExternal, exact: true })
      const { token: secret, ...info } = created
      queryClient.setQueryData<ExternalMcpStatus>(queryKeys.mcpExternal, (prev) => ({
        enabled: true,
        createdAt: prev?.createdAt ?? created.createdAt,
        tokens: [...(prev?.tokens ?? []), info],
      }))
      setIssued({ id: created.id, secret })
    } catch (err) {
      setError(`生成令牌失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }
  const revoke = async () => {
    const ok = await confirmDialog({
      title: '撤销全部令牌？',
      message: '正在使用这些令牌的应用会立即断开，需要重新生成令牌并配置。',
      confirmLabel: '撤销全部',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    setError(null)
    try {
      await api.revokeExternalMcp()
      await queryClient.cancelQueries({ queryKey: queryKeys.mcpExternal, exact: true })
      queryClient.setQueryData<ExternalMcpStatus>(queryKeys.mcpExternal, {
        enabled: false,
        tokens: [],
      })
      setIssued(null)
    } catch (err) {
      setError(`撤销全部令牌失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }
  const revokeOne = async (id: string, label: string) => {
    const ok = await confirmDialog({
      title: `撤销令牌「${label}」？`,
      message: '使用它的应用会立即断开，撤销后不能恢复。',
      confirmLabel: '撤销令牌',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    setError(null)
    try {
      await api.revokeExternalMcpToken(id)
      await queryClient.cancelQueries({ queryKey: queryKeys.mcpExternal, exact: true })
      queryClient.setQueryData<ExternalMcpStatus>(queryKeys.mcpExternal, (prev) => {
        const tokens = (prev?.tokens ?? []).filter((t) => t.id !== id)
        return { ...prev, enabled: tokens.length > 0, tokens }
      })
      setIssued((current) => (current?.id === id ? null : current))
    } catch (err) {
      setError(`撤销令牌失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }
  const toggleScope = (scope: ExternalMcpScope) =>
    setScopes((cur) => (cur.includes(scope) ? cur.filter((s) => s !== scope) : [...cur, scope]))
  const tokens = status?.tokens ?? []
  const text = token ? mcpClientConfig(client, url, token) : ''
  const copied = copiedText === text
  const copy = async () => {
    setError(null)
    setCopiedText(null)
    try {
      await navigator.clipboard.writeText(text)
      setCopiedText(text)
    } catch {
      setError('复制失败，请手动选择并复制上方配置。')
    }
  }

  if (!status)
    return loadError ? (
      <div className="flex flex-col gap-3">
        <p role="alert" className="text-sm text-danger">
          读取连接状态失败：{loadError.message}
        </p>
        <Button
          variant="secondary"
          className="self-start"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          {isFetching ? '正在重试…' : '重试'}
        </Button>
      </div>
    ) : (
      <p role="status" className="text-sm text-ink-subtle">
        正在读取连接状态…
      </p>
    )
  return (
    <div className="flex flex-col gap-section">
      {token && (
        <section
          aria-label="连接配置"
          className="flex flex-col gap-block rounded-lg bg-surface-2 p-block"
        >
          <p className="ui-note">
            复制下面的配置，粘贴到要连接的应用。令牌只显示这一次，拿到它就能操作你的画布，不要发给别人。
          </p>
          <div className="flex">
            <Segmented label="客户端" value={client} onChange={setClient} options={CLIENTS} />
          </div>
          <div className="relative">
            <pre
              data-testid="external-mcp-config"
              className="ui-scrollbar max-h-48 overflow-auto rounded-lg bg-surface p-3 pr-20 font-mono text-xs whitespace-pre-wrap break-all ring-1 ring-line ring-inset"
            >
              {text}
            </pre>
            <Button variant="secondary" size="xs" className="absolute top-2 right-2" onClick={copy}>
              <Icon name={copied ? 'check' : 'copy'} size={12} />
              {copied ? '已复制' : '复制'}
            </Button>
          </div>
          <p className="ui-help">Plein 的端口改变后需要重新配置。</p>
        </section>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {status.enabled && (
        <section className="flex flex-col gap-related">
          <div className="flex items-center justify-between gap-related">
            <h4 className="text-sm font-semibold">已有令牌</h4>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void revoke()}>
              撤销全部
            </Button>
          </div>
          {tokens.length > 0 && (
            <ul className="divide-y divide-line rounded-lg ring-1 ring-line" aria-label="已有令牌">
              {tokens.map((t) => (
                <li key={t.id} className="flex items-center gap-block px-block py-related text-sm">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium" title={t.name}>
                      {t.name}
                    </span>
                    <span className="text-xs text-ink-subtle">
                      {t.scopes.map((s) => SCOPE_LABELS[s].label).join('、')}
                      {t.scopes.includes('run') &&
                        (t.dailyRunLimit
                          ? ` · 每天最多运行 ${t.dailyRunLimit} 次`
                          : ' · 运行次数不限')}
                      {' · '}
                      <span title={t.lastUsedAt ? fullTime(t.lastUsedAt) : undefined}>
                        {t.lastUsedAt
                          ? `${relativeTime(t.lastUsedAt)}使用`
                          : `${relativeTime(t.createdAt)}创建，还没有使用过`}
                      </span>
                    </span>
                  </div>
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={busy}
                    aria-label={`撤销令牌 ${t.name}`}
                    onClick={() => void revokeOne(t.id, t.name)}
                  >
                    撤销
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <section className="flex flex-col gap-block" aria-label="新增令牌">
        <h4 className="text-sm font-semibold">新增令牌</h4>
        <div className="grid gap-block sm:grid-cols-2">
          <div className="ui-field">
            <label className="ui-label" htmlFor={`${field}-name`}>
              名称
            </label>
            <Input
              id={`${field}-name`}
              value={name}
              maxLength={40}
              placeholder="要连接的应用"
              aria-label="令牌名称"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          {canRun && (
            <div className="ui-field">
              <label className="ui-label" htmlFor={`${field}-limit`}>
                每天最多运行（次）
              </label>
              <Input
                id={`${field}-limit`}
                inputMode="numeric"
                placeholder="不限"
                value={dailyRunLimit}
                aria-label="每日运行次数上限"
                onChange={(e) => setDailyRunLimit(e.target.value.replace(/\D/g, ''))}
              />
            </div>
          )}
        </div>
        <fieldset className="m-0 flex flex-col gap-tight border-0 p-0">
          <legend className="ui-label mb-tight">权限</legend>
          <div className="grid gap-x-block gap-y-related sm:grid-cols-2">
            {EXTERNAL_MCP_SCOPES.map((scope) => (
              <div key={scope} className="flex items-start gap-related">
                <Checkbox
                  checked={scopes.includes(scope)}
                  onCheckedChange={() => toggleScope(scope)}
                  aria-labelledby={`${field}-${scope}`}
                  aria-describedby={`${field}-${scope}-hint`}
                />
                {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- 点文字等同点复选框，键盘操作由复选框负责 */}
                <span className="cursor-default" onClick={() => toggleScope(scope)}>
                  <span id={`${field}-${scope}`} className="block text-sm">
                    {SCOPE_LABELS[scope].label}
                  </span>
                  <span id={`${field}-${scope}-hint`} className="ui-help block">
                    {SCOPE_LABELS[scope].hint}
                  </span>
                </span>
              </div>
            ))}
          </div>
        </fieldset>
        <p className="ui-help">
          视频生成和删除操作会先请求确认；图片、文本和配音可能直接产生费用。
        </p>
        <Button
          variant={token ? 'secondary' : 'primary'}
          className="self-start"
          disabled={busy || scopes.length === 0}
          title={scopes.length === 0 ? '至少选择一项权限' : undefined}
          onClick={issue}
        >
          {status.enabled ? '新增令牌' : '生成连接令牌'}
        </Button>
      </section>
    </div>
  )
}
