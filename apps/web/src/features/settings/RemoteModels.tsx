import {
  REMOTE_MODELS_PULL_TIMEOUT_MS,
  type ProviderConfigView,
  type ProviderInfo,
} from '@plein/protocol'
import { useState } from 'react'
import { api } from '../../api/client'
import { Button } from '../../ui/Button'
import { fullTime, relativeTime } from '../../ui/format'

/** 平台列表只用于核对当前渠道，无法匹配的 ID 与已接入模型分开展示。 */
export function RemoteModels({
  provider,
  unmatched = [],
  pending = false,
  onRefreshed,
  onConfigReload,
  disabled = false,
}: {
  provider: ProviderInfo
  unmatched?: string[]
  pending?: boolean
  onRefreshed(): void | Promise<void>
  onConfigReload?: () => unknown
  disabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!provider.supportsRemoteModels) return null
  const status = provider.remoteModels
  const refresh = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.refreshRemoteModels(provider.id)
      await onConfigReload?.()
      await onRefreshed()
    } catch (err) {
      setError(`刷新失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
      <Button
        variant="secondary"
        disabled={busy || disabled || pending}
        onClick={() => void refresh()}
      >
        {busy ? '正在刷新…' : '刷新模型列表'}
      </Button>
      <span title={status?.fetchedAt ? fullTime(status.fetchedAt) : undefined}>
        {!status || status.fetchedAt === null
          ? '还没有从平台拉取过模型列表'
          : `上次刷新：${relativeTime(status.fetchedAt)}`}
      </span>
      {pending && <span>正在后台拉取模型列表，完成后自动更新</span>}
      {status?.status === 'stale' && <span>列表已超过 24 小时，建议刷新</span>}
      <span className="w-full">
        刷新只核对目录里的模型是否可用，平台新上的型号要等应用更新后才能选。
      </span>
      {unmatched.length > 0 && (
        <details className="w-full min-w-0">
          <summary className="cursor-pointer">
            平台返回了 {unmatched.length} 个本渠道未接入的模型，暂不可选
          </summary>
          <ul className="mt-1 max-h-40 overflow-auto break-all font-mono">
            {unmatched.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
        </details>
      )}
      {(error ?? status?.error) && (
        <span className="text-danger" role="alert">
          {error ?? `上次刷新失败：${status?.error}`}
        </span>
      )}
    </div>
  )
}

/** 轮询间隔；总窗口按服务端拉取超时（REMOTE_MODELS_PULL_TIMEOUT_MS）推导并留 25% 余量 */
const POLL_INTERVAL_MS = 1500
export const REMOTE_MODELS_POLL_ATTEMPTS =
  Math.ceil((REMOTE_MODELS_PULL_TIMEOUT_MS * 1.25) / POLL_INTERVAL_MS) + 1

/**
 * 等待保存触发的后台拉取结束：等待中只轮询状态，结束或最后一次再读完整视图。
 * 超时也返回最后一次读到的视图（可能仍 pending），由调用方刷新目录——
 * 目录重载时后台若已完成，结果随之可见。组件卸载通过 signal 中止，返回 null
 */
export async function awaitRemoteModelsSettled<
  V extends { remoteModelsPending?: boolean } = ProviderConfigView,
>(
  id: string,
  opts: {
    attempts?: number
    delayMs?: number
    signal?: AbortSignal
    getConfig?: (id: string) => Promise<V | undefined>
  } = {},
): Promise<V | null> {
  const attempts = opts.attempts ?? REMOTE_MODELS_POLL_ATTEMPTS
  const delay = opts.delayMs ?? POLL_INTERVAL_MS
  let last: V | undefined
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts.signal?.aborted) return null
    await new Promise((ok) => setTimeout(ok, delay))
    if (opts.signal?.aborted) return null
    // 最后一次即使仍在拉取也要读全量，避免用轻量 pending 状态覆盖设置页。
    if (!opts.getConfig && attempt < attempts - 1) {
      const response = await api.pollProviderConfig(id, opts.signal)
      if (response.remoteModelsPending) continue
      return response as unknown as V
    }
    const view = opts.getConfig
      ? await opts.getConfig(id)
      : ((await api.providerConfig(id)) as unknown as V)
    // 字段缺省即表示拉取已结束；结束后由调用方重载目录与核对结果
    if (view && !view.remoteModelsPending) return view
    last = view ?? last
  }
  return last ?? null
}
