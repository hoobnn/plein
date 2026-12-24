import {
  canvasChannels,
  uploadChannels,
  externalMediaPath,
  type ExternalMediaReceipt,
  type ExternalPlatform,
  type ExternalTarget,
} from '@plein/protocol'
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../api/client'
import { json, request } from '../../api/http'
import { useCanvas } from '../../stores/canvas'
import { useSession } from '../../stores/session'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Modal, ModalHeader } from '../../ui/Modal'
import { AnimatePresence } from '../../ui/motion'
import { Select } from '../../ui/Select'
import { ExternalSignIn } from './ExternalSignIn'

type Destination = ExternalTarget & { title: string }
type Props = { assetId: string; name: string; className: string }

export function UploadMedia(props: Props) {
  const enabled = useSession((s) => s.info?.externalCanvas === true)
  const canvasId = useCanvas((s) => s.canvasId)
  if (!enabled || !canvasId || !uploadChannels.length) return null
  return <UploadSession key={canvasId + ':' + props.assetId} {...props} canvasId={canvasId} />
}

function UploadSession({ canvasId, assetId, name, className }: Props & { canvasId: string }) {
  const cache = useQueryClient()
  const key = ['external-upload-destination', canvasId]
  const { data: last } = useQuery<Destination>({
    queryKey: key,
    queryFn: skipToken,
    gcTime: Infinity,
  })
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )
  async function send(destination: Destination) {
    if (busy || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')
    const { provider, target, title } = destination
    try {
      const receipt = await request<ExternalMediaReceipt>(externalMediaPath(canvasId, 'upload'), {
        ...json('POST', { provider, target, localAssetId: assetId }),
        signal: controller.signal,
      })
      controller.signal.throwIfAborted()
      cache.setQueryData(key, destination)
      setOpen(false)
      const text =
        receipt.scope === 'space'
          ? `${canvasChannels[provider].spaceLabel} ${receipt.teamId} · ${receipt.assetId}`
          : `${canvasChannels[provider].label}「${title}」 · ${receipt.scope === 'canvas' ? receipt.assetId : receipt.resourceId}`
      useCanvas.getState().notify(`素材已上传到${text}`)
    } catch (err) {
      if (controller.signal.aborted) return
      const message = err instanceof Error ? err.message : '上传失败，请核对线上项目'
      setError(message)
      if (!open) useCanvas.getState().notify(message)
    } finally {
      if (!controller.signal.aborted) setBusy(false)
      if (active.current === controller) active.current = null
    }
  }
  const label = last
    ? `上传到${canvasChannels[last.provider].label} · ${last.title}（${last.target}）`
    : '上传到线上画布'
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={busy}
        aria-label={label}
        title={label}
        onClick={() => (last ? void send(last) : setOpen(true))}
      >
        <Icon name={busy ? 'retry' : 'upload'} size={14} />
      </button>
      {last && (
        <button
          type="button"
          className={className}
          disabled={busy}
          aria-label="更换线上上传目标"
          title="更换线上上传目标"
          onClick={() => {
            setError('')
            setOpen(true)
          }}
        >
          <Icon name="chevronDown" size={12} />
        </button>
      )}
      <AnimatePresence>
        {open && (
          <UploadPicker
            canvasId={canvasId}
            name={name}
            assetId={assetId}
            last={last}
            error={error}
            busy={busy}
            onClose={() => setOpen(false)}
            onSend={send}
          />
        )}
      </AnimatePresence>
    </>
  )
}

function UploadPicker({
  canvasId,
  name,
  assetId,
  last,
  busy,
  error,
  onClose,
  onSend,
}: {
  canvasId: string
  name: string
  assetId: string
  last: Destination | undefined
  busy: boolean
  error: string
  onClose(): void
  onSend(destination: Destination): void
}) {
  const [provider, setProvider] = useState<ExternalPlatform>(
    last?.provider ?? uploadChannels[0]!.value,
  )
  const [space, setSpace] = useState(
    last && canvasChannels[last.provider].spaceLabel ? (last.target.split('/')[0] ?? '') : '',
  )
  const [target, setTarget] = useState(last?.target ?? '')
  const channel = canvasChannels[provider]
  const hasSpaces = !!channel.spaceLabel
  const spaces = useQuery({
    queryKey: ['external-upload-spaces', canvasId, provider],
    enabled: hasSpaces,
    retry: false,
    queryFn: ({ signal }) => api.externalCanvasSpaces(canvasId, provider, signal),
  })
  const team = hasSpaces ? spaces.data?.find((s) => s.id === space) : undefined
  const projects = useQuery({
    queryKey: ['external-upload-projects', canvasId, provider, team?.id],
    enabled: !hasSpaces || !!team,
    retry: false,
    queryFn: ({ signal }) =>
      api.externalCanvasProjects(canvasId, { provider, space: team?.id }, signal),
  })
  const receipts = useQuery({
    queryKey: ['external-upload-receipts', canvasId, assetId],
    retry: false,
    staleTime: 0,
    queryFn: ({ signal }) =>
      request<ExternalMediaReceipt[]>(externalMediaPath(canvasId, 'receipts'), {
        ...json('POST', { localAssetId: assetId }),
        signal,
      }),
  })
  const previous = receipts.data?.find((r) => r.provider === provider && r.target === target)
  const project = projects.data?.find((p) => p.id === target)
  const query = hasSpaces && !team ? spaces : projects
  return (
    <Modal
      label="上传到线上画布"
      size="sm"
      isolateKeys
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <ModalHeader title="上传到线上画布" meta={name} onClose={onClose} closeDisabled={busy} />
      <div className="flex flex-col gap-3 p-4">
        <Select
          aria-label="同步渠道"
          disabled={busy}
          value={provider}
          options={uploadChannels}
          onChange={(v) => {
            setProvider(v as ExternalPlatform)
            setTarget('')
            setSpace('')
          }}
        />
        {channel.spaceLabel && (
          <Select
            aria-label={channel.spaceLabel}
            disabled={busy || !spaces.data}
            value={space}
            options={[
              { value: '', label: '选择' + channel.spaceLabel },
              ...(spaces.data ?? []).map((s) => ({ value: s.id, label: s.title || s.id })),
            ]}
            onChange={(v) => {
              setSpace(v)
              setTarget('')
            }}
          />
        )}
        <Select
          aria-label="目标项目"
          disabled={busy || !projects.data}
          value={target}
          options={[
            { value: '', label: '选择线上项目' },
            ...(projects.data ?? []).map((p) => ({ value: p.id, label: p.title || p.id })),
          ]}
          onChange={setTarget}
        />
        {query.isLoading && <p role="status">正在读取线上项目…</p>}
        {query.data?.length === 0 && <p>没有可选{hasSpaces && !team ? '空间' : '项目'}</p>}
        {query.error && (
          <>
            <p role="alert">{query.error.message}</p>
            <ExternalSignIn
              key={provider}
              canvasId={canvasId}
              provider={provider}
              onReady={() => void query.refetch()}
            />
            <Button size="sm" onClick={() => void query.refetch()}>
              重新读取
            </Button>
          </>
        )}
        <p className="text-xs text-ink-muted break-all">
          {project && project.id + ' · '}
          {channel.upload === 'space'
            ? '仅上传到项目所属空间，不会添加到项目节点或替换选片。'
            : '仅保存为项目资源，不会新建画布节点。'}
          上传成功后，本画布可一键传到同一目标。
        </p>
        {previous && (
          <p className="text-xs break-all">
            上次上传回执 · {previous.scope === 'project' ? previous.resourceId : previous.assetId}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        <Button
          variant="primary"
          disabled={busy || !project || !!query.error}
          onClick={() =>
            project &&
            onSend({
              provider,
              target,
              title: team ? `${team.title} / ${project.title}` : project.title || target,
            })
          }
        >
          {busy
            ? '正在上传…'
            : channel.upload === 'space'
              ? '上传到' + channel.spaceLabel
              : '上传到项目素材库'}
        </Button>
      </div>
    </Modal>
  )
}
