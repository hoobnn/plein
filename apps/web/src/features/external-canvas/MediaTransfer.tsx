import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { externalMediaPath, type ExternalTarget, type RemoteMedia } from '@plein/protocol'
import { useState } from 'react'
import { json, request } from '../../api/http'
import { mediaApi } from '../media-library/client'
import { Select } from '../../ui/Select'

import { listMedia } from './import-selection'

const mediaKey = (item: RemoteMedia) => JSON.stringify([item.nodeId, item.assetId])

export function MediaTransfer({
  canvasId,
  target,
  nodeId,
  busy,
  direction,
  onImport,
  onReplace,
}: {
  canvasId: string
  target: ExternalTarget
  nodeId?: string
  busy: boolean
  direction: 'both' | 'pull' | 'push'
  onImport(items: RemoteMedia[]): void
  onReplace?(media: RemoteMedia, localAssetId: string): void
}) {
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  const [replacing, setReplacing] = useState('')
  const media = useQuery({
    queryKey: ['external-media', canvasId, target.provider, target.target],
    queryFn: ({ signal }) => listMedia(canvasId, target, signal),
    retry: false,
    refetchOnWindowFocus: false,
  })
  const candidates = (media.data ?? []).filter(
    (m) => (!nodeId || nodeId === m.nodeId) && (direction !== 'push' || m.replaceable),
  )
  const selected =
    candidates.length === 1 ? candidates : candidates.filter((m) => checked.has(mediaKey(m)))
  const item = selected.length === 1 ? selected[0] : undefined
  const locked = busy || media.isFetching
  if (media.isError)
    return (
      <p role="alert" className="mt-3 text-xs text-ink-muted">
        即梦素材暂时无法读取。{' '}
        <button type="button" onClick={() => void media.refetch()} className="ui-btn ui-btn-xs">
          重试
        </button>
      </p>
    )
  if (!candidates.length)
    return nodeId ? null : (
      <p role="status" className="text-xs text-ink-muted">
        {media.isFetching ? '正在读取相关素材…' : '没有可导入的相关素材'}
      </p>
    )
  const all = selected.length === candidates.length
  const label = nodeId ? '即梦媒体素材' : '项目相关素材'
  return (
    <fieldset className="mt-3 min-w-0 space-y-2 border-t border-line pt-2" disabled={locked}>
      <legend className="text-sm font-medium">{label}</legend>
      {candidates.length > 1 ? (
        <>
          {direction !== 'push' && (
            <label className="flex min-h-12 cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="accent-accent"
                checked={all}
                ref={(input) => {
                  if (input) input.indeterminate = selected.length > 0 && !all
                }}
                onChange={() => setChecked(all ? new Set() : new Set(candidates.map(mediaKey)))}
              />
              全选{nodeId ? '本节点素材' : '相关素材'}（{candidates.length}）
            </label>
          )}
          <div className="ui-scrollbar max-h-48 overflow-auto">
            {candidates.map((m) => {
              const key = mediaKey(m)
              return (
                <label
                  key={key}
                  className="flex min-h-12 cursor-pointer items-center gap-2 text-sm wrap-anywhere"
                >
                  <input
                    type={direction === 'push' ? 'radio' : 'checkbox'}
                    name={direction === 'push' ? 'replaceVersion' : undefined}
                    className="accent-accent"
                    checked={checked.has(key)}
                    onChange={() => {
                      const next = direction === 'push' ? new Set<string>() : new Set(checked)
                      if (next.has(key)) next.delete(key)
                      else next.add(key)
                      setChecked(next)
                      setReplacing('')
                    }}
                  />
                  {m.title || m.kind} · {m.assetId}
                  {!nodeId && ' · ' + m.nodeId}
                </label>
              )
            })}
          </div>
        </>
      ) : (
        <p className="text-xs text-ink-muted wrap-anywhere">
          {item?.title} · {item?.assetId}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {direction !== 'push' && (
          <button
            type="button"
            className="ui-btn ui-btn-secondary ui-btn-sm"
            disabled={locked || !selected.length}
            onClick={() => onImport(selected)}
          >
            {candidates.length === 1 ? '将此素材导入 Plein' : `导入所选素材（${selected.length}）`}
          </button>
        )}
        {direction !== 'pull' && onReplace && item?.replaceable && (
          <button
            type="button"
            className="ui-btn ui-btn-secondary ui-btn-sm"
            aria-expanded={replacing === mediaKey(item)}
            onClick={() => setReplacing(replacing === mediaKey(item) ? '' : mediaKey(item))}
          >
            选择 Plein 素材替换
          </button>
        )}
      </div>
      {direction !== 'pull' && onReplace && item?.replaceable && replacing === mediaKey(item) && (
        <LocalAssetPicker
          key={replacing}
          kind={item.kind}
          busy={locked}
          action="替换即梦当前素材"
          onSave={(id) => onReplace(item, id)}
        />
      )}
    </fieldset>
  )
}

function LocalAssetPicker({
  kind,
  busy,
  action,
  onSave,
}: {
  kind: RemoteMedia['kind']
  busy: boolean
  action: string
  onSave(assetId: string): void
}) {
  const [localId, setLocalId] = useState('')
  const local = useInfiniteQuery({
    queryKey: ['external-local-assets', kind],
    queryFn: ({ pageParam, signal }) => mediaApi.list({ kind, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    retry: false,
  })
  const asset = local.data?.pages.flatMap((p) => p.items).find((a) => a.id === localId)
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        aria-label="Plein 素材"
        value={localId}
        disabled={busy || local.isLoading}
        className="max-w-full"
        options={[
          { value: '', label: local.isLoading ? '正在读取素材…' : '选择同类型素材' },
          ...(local.data?.pages.flatMap((p) => p.items) ?? []).map((a) => ({
            value: a.id,
            label: `${a.name || a.kind} · ${a.id.slice(0, 8)}`,
          })),
        ]}
        onChange={setLocalId}
      />
      {local.hasNextPage && (
        <button
          type="button"
          className="ui-btn ui-btn-sm"
          disabled={busy || local.isFetching}
          onClick={() => void local.fetchNextPage()}
        >
          更多素材
        </button>
      )}
      {local.isError ? (
        <button
          type="button"
          className="ui-btn ui-btn-sm"
          disabled={busy}
          onClick={() => void local.refetch()}
        >
          重新读取 Plein 素材
        </button>
      ) : (
        asset && (
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={busy}
            onClick={() => onSave(asset.id)}
          >
            {action}
          </button>
        )
      )}
      {local.isSuccess && local.data.pages[0]?.items.length === 0 && (
        <p className="text-xs text-ink-muted">Plein 暂无同类型素材</p>
      )}
    </div>
  )
}

const mediaKinds = [
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '音频' },
]
export function PublishMedia({
  busy,
  onPublish,
}: {
  busy: boolean
  onPublish(assetId: string): void
}) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<RemoteMedia['kind']>('image')
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        aria-expanded={open}
        disabled={busy}
        className="ui-btn ui-btn-secondary ui-btn-sm"
        onClick={() => setOpen(!open)}
      >
        导出 Plein 素材
      </button>
      {open && (
        <>
          <Select
            value={kind}
            aria-label="导出素材类型"
            options={mediaKinds}
            disabled={busy}
            onChange={(v) => setKind(v as RemoteMedia['kind'])}
          />
          <LocalAssetPicker
            key={kind}
            kind={kind}
            busy={busy}
            action="保存到即梦画布"
            onSave={onPublish}
          />
        </>
      )}
    </div>
  )
}

export function publishMedia(canvasId: string, target: ExternalTarget, localAssetId: string) {
  return request<{ nodeId: string; assetId: string }>(
    externalMediaPath(canvasId, 'publish'),
    json('POST', { ...target, localAssetId }),
  )
}
