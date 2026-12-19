import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  canvasChannels,
  channelOptions,
  type ExternalAction,
  type ExternalApply,
  type ExternalPlatform,
  type ExternalPreview,
  type ExternalRow,
  type ExternalSpace,
  type RemoteMedia,
  ExternalTarget,
} from '@plein/protocol'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { MediaTransfer, PublishMedia, publishMedia } from './MediaTransfer'
import { actionLabel, RowDetails, type ReviewScope, type SourceNavigation } from './NodeComparison'
import { ReviewList, reviewRows, canImport } from './ReviewList'
import { ExternalWatchControl, useSyncDirection, type SyncDirection } from './ExternalWatch'
import {
  importSelection,
  mediaTarget,
  transferMedia,
  writeTarget,
  type MediaSelection,
} from './import-selection'
import { ExternalSignIn } from './ExternalSignIn'
import { SpacePicker } from './SpacePicker'
import { api } from '../../api/client'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'
import { Modal, ModalHeader } from '../../ui/Modal'
import { Select } from '../../ui/Select'
import { useOverlayClosing } from '../../ui/motion'
import { useCanvas } from '../../stores/canvas'

export function ExternalCanvasDialog({ canvasId, onClose }: { canvasId: string; onClose(): void }) {
  const storageKey = 'plein.external-canvas.last-target.' + canvasId
  const [{ provider, target }, setDestination] = useState<ExternalTarget>(() => {
    try {
      const saved = ExternalTarget.safeParse(
        JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'),
      )
      if (saved.success) return saved.data
    } catch {
      // A blocked storage API should not prevent choosing a project.
    }
    return { provider: channelOptions[0]!.value, target: '' }
  })
  const channel = canvasChannels[provider]
  const retryRead = useRef<'spaces' | 'projects' | 'preview'>('preview')
  const [spaces, setSpaces] = useState<ExternalSpace[] | null>(null)
  const [space, setSpace] = useState('')
  const [projects, setProjects] = useState<{ id: string; title: string }[] | null>(null)
  const [preview, setPreview] = useState<ExternalPreview | null>(null)
  const [selected, setSelected] = useState('')
  const [filter, setFilter] = useState('')
  const [navigation, setNavigation] = useState<SourceNavigation | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [showAssets, setShowAssets] = useState(false)
  const { direction, changeDirection } = useSyncDirection(canvasId, { provider, target })
  const active = useRef<AbortController | null>(null)
  const closing = useOverlayClosing()
  const cache = useQueryClient()
  useEffect(() => {
    if (closing) active.current?.abort()
  }, [closing])
  useEffect(
    () => () => {
      active.current?.abort()
    },
    [],
  )
  const fieldId = useId()
  const input = useRef<HTMLInputElement>(null)
  const targets = useQuery({
    queryKey: ['external-canvas-targets', canvasId],
    queryFn: ({ signal }) => api.externalCanvasTargets(canvasId, signal),
    retry: false,
  })
  const known = targets.data?.filter((t) => t.provider === provider) ?? []
  const [scope, setScope] = useState<ReviewScope>('all')
  const visible = useMemo(
    () => reviewRows(preview?.rows ?? [], scope, filter),
    [preview, scope, filter],
  )
  const row =
    visible.find((r) => r.rowId === selected) ??
    visible.find((r) => r.state !== 'synced') ??
    visible[0]

  function inspectSource(source: ExternalRow, referenceKey: string, candidate: string) {
    if (!row || !source.remoteId) return
    const origin = {
      rowId: row.rowId,
      title: row.local?.title || row.remote?.title || '无标题',
      filter,
      scope,
      referenceKey,
      candidate,
    }
    setNavigation({ trail: [...(navigation?.trail ?? []), origin], focusKey: '' })
    if (!visible.some((r) => r.rowId === source.rowId)) {
      setScope('all')
      setFilter(source.remoteId)
    }
    setSelected(source.rowId)
  }
  function returnFromSource() {
    const previous = navigation?.trail.at(-1)
    if (!navigation || !previous) return
    setNavigation({
      trail: navigation.trail.slice(0, -1),
      focusKey: previous.referenceKey,
      candidate: previous.candidate,
    })
    setFilter(previous.filter)
    setScope(previous.scope)
    setSelected(previous.rowId)
  }
  function changeTarget(id: string, platform = provider) {
    setNavigation(null)
    setShowAssets(false)
    setDestination({ provider: platform, target: id })
    setScope('all')
    setPreview(null)
    setSelected('')
    setFilter('')
    setMessage('')
    setError('')
  }

  async function run(
    label: string,
    task: (signal: AbortSignal) => Promise<unknown>,
    retry: 'spaces' | 'projects' | 'preview' = 'preview',
  ) {
    if (closing || active.current) return
    retryRead.current = retry
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')
    setMessage(label)
    try {
      await task(controller.signal)
    } catch (err) {
      if (!controller.signal.aborted) {
        setMessage('')
        setError(err instanceof Error ? err.message : '请求失败，请重新读取')
      }
    } finally {
      if (controller.signal.aborted) setMessage('')
      setBusy(false)
      active.current = null
    }
  }

  async function read(
    ref: ExternalTarget,
    signal: AbortSignal,
    focusRow?: Pick<ExternalRow, 'localId' | 'remoteId'>,
    expectedTarget?: string,
  ) {
    setNavigation(null)
    // Invalidate the previous revision before fetching. A failed refresh must not leave old actions enabled.
    setPreview(null)
    const next = await api.externalCanvasPreview(canvasId, ref, signal)
    signal.throwIfAborted()
    if (expectedTarget && mediaTarget(next).target !== expectedTarget)
      throw new Error('线上项目或空间已切换，请重新读取差异后再导入')
    // A new preview can contain another selected resource even if the card text is unchanged.
    void cache.invalidateQueries({
      queryKey: ['external-media', canvasId, ref.provider, mediaTarget(next).target],
      exact: true,
      refetchType: 'none',
    })
    if (focusRow) {
      const match = next.rows.find(
        (r) =>
          (r.localId && r.localId === focusRow.localId) ||
          (r.remoteId && r.remoteId === focusRow.remoteId),
      )
      if (match) {
        if (!reviewRows([match], scope, filter).length) {
          setScope('all')
          setFilter('')
        }
        setSelected(match.rowId)
      }
    }
    setPreview(next)
    const destination = { provider: next.provider, target: next.target }
    setDestination(destination)
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(destination))
    } catch {
      // Keep the verified project in this open dialog when storage is unavailable.
    }
    setMessage(next.rows.length ? `共 ${next.rows.length} 个节点` : '两边尚无可同步的节点')
    return next
  }
  async function refreshAfter(
    ref: ExternalTarget,
    signal: AbortSignal,
    receipt: string,
    focusRow: Pick<ExternalRow, 'localId' | 'remoteId'> | undefined = row,
  ) {
    signal.throwIfAborted()
    setMessage(receipt + '，正在重新读取…')
    void targets.refetch()
    try {
      await read(ref, signal, focusRow)
    } catch (reason) {
      throw new Error(
        receipt +
          '。读取最新差异失败，请重新读取。' +
          (reason instanceof Error ? reason.message : ''),
      )
    }
    setMessage(receipt)
  }
  function apply(
    entry: ExternalRow,
    action: ExternalAction,
    options?: Pick<ExternalApply, 'remoteId' | 'resolutions'>,
  ) {
    if (!preview) return
    if (action === 'pull' && canImport(entry)) {
      importFromProject([entry], 'selected')
      return
    }
    const ref = { provider: preview.provider, target: preview.target }
    void run('正在更新…', async (signal) => {
      setPreview(null)
      await api.externalCanvasApply(canvasId, {
        ...writeTarget(preview),
        rowId: entry.rowId,
        revision: entry.revision,
        action,
        ...options,
      })
      await refreshAfter(ref, signal, `已完成「${actionLabel(entry, action)}」`)
    })
  }
  function importFromProject(rows: ExternalRow[] | 'all', media: MediaSelection) {
    if (direction === 'push' || !target.trim()) return
    void run('正在读取线上项目…', async (signal) => {
      const snapshot =
        rows === 'all' || !preview
          ? await read(
              { provider, target: target.trim() },
              signal,
              undefined,
              preview ? mediaTarget(preview).target : undefined,
            )
          : preview
      const newRows = rows === 'all' ? snapshot.rows.filter(canImport) : rows
      setPreview(null)
      const result = await importSelection(canvasId, snapshot, newRows, media, signal, setMessage)
      const focus = newRows.find((item) => item.rowId === row?.rowId) ?? newRows[0]
      const receipt =
        media === 'all' || (media === 'selected' && (result.assets || result.reused))
          ? `已导入 ${result.nodes} 个新增节点、${result.assets} 份素材`
          : Array.isArray(media)
            ? `已将 ${result.assets} 份素材导入 Plein`
            : `已导入 ${result.nodes} 个线上节点`
      await refreshAfter(
        { provider: snapshot.provider, target: snapshot.target },
        signal,
        result.reused ? `${receipt}，复用 ${result.reused} 份已有素材` : receipt,
        focus,
      )
    })
  }
  function replace(media: RemoteMedia, localAssetId: string) {
    if (direction === 'pull' || !preview || media.nodeId !== row?.remoteId) return
    void run('正在替换线上素材…', async (signal) => {
      setPreview(null)
      await transferMedia(canvasId, mediaTarget(preview), media, localAssetId)
      await refreshAfter(
        { provider: preview.provider, target: preview.target },
        signal,
        '已替换线上素材',
      )
    })
  }
  function listSpaces() {
    void run(
      '正在读取短剧空间…',
      async (signal) => {
        const list = await api.externalCanvasSpaces(canvasId, provider, signal)
        signal.throwIfAborted()
        setSpaces(list)
        setMessage('')
      },
      'spaces',
    )
  }
  function listProjects(selectedSpace = space) {
    setProjects(null)
    void run(
      '正在读取线上项目…',
      async (signal) => {
        const list = await api.externalCanvasProjects(
          canvasId,
          { provider, space: selectedSpace || undefined },
          signal,
        )
        signal.throwIfAborted()
        setProjects(list)
        setMessage(
          list.length ? '' : channel.spaceLabel ? '此空间没有可选项目' : '当前账号没有可选项目',
        )
      },
      'projects',
    )
  }

  return (
    <Modal label="线上画布同步" size="lg" isolateKeys initialFocus={input} onClose={onClose}>
      <ModalHeader title="线上画布同步" onClose={onClose} />
      <div className="ui-scrollbar min-h-0 overflow-auto">
        <form
          className="space-y-block p-group"
          onSubmit={(event) => {
            event.preventDefault()
            if (target.trim())
              void run('正在比对节点…', (signal) =>
                read({ provider, target: target.trim() }, signal),
              )
          }}
        >
          <div className="grid grid-cols-1 items-end gap-related sm:grid-cols-[auto_minmax(0,1fr)_auto]">
            <div className="ui-field">
              <label className="block text-xs text-ink-muted" htmlFor={fieldId + '-provider'}>
                同步渠道
              </label>
              <Select
                id={fieldId + '-provider'}
                aria-label="同步渠道"
                value={provider}
                options={channelOptions}
                disabled={busy}
                onChange={(value) => {
                  setSpaces(null)
                  setSpace('')
                  setProjects(null)
                  changeTarget('', value as ExternalPlatform)
                }}
              />
            </div>
            <div className="ui-field">
              <label htmlFor={fieldId} className="block text-xs text-ink-muted">
                线上项目链接或 ID
              </label>
              <Input
                id={fieldId}
                ref={input}
                value={target}
                className="w-full"
                spellCheck={false}
                autoComplete="off"
                placeholder={channel.placeholder}
                maxLength={2048}
                disabled={busy}
                onChange={(event) => changeTarget(event.target.value)}
              />
            </div>
            <div className="flex flex-wrap gap-related max-sm:[&>button]:flex-1">
              <Button type="submit" variant="primary" disabled={busy || !target.trim()}>
                读取差异
              </Button>
              {direction !== 'push' && (
                <Button
                  variant="secondary"
                  disabled={busy || !target.trim()}
                  onClick={() => importFromProject('all', 'all')}
                  title="将整个项目的新增节点和可用媒体素材导入 Plein"
                >
                  一键导入画布
                </Button>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {preview && (
              <a
                className="ui-btn ui-btn-quiet ui-btn-sm"
                target="_blank"
                rel="noopener noreferrer"
                href={canvasChannels[preview.provider].open(preview.target)}
              >
                打开线上画布
              </a>
            )}
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => listProjects()}>
              我的线上项目
            </Button>
            {channel.spaceLabel && (
              <SpacePicker
                label={channel.spaceLabel}
                value={space}
                spaces={spaces}
                disabled={busy}
                onToggle={(open) => {
                  if (open && !spaces) listSpaces()
                  if (!open && retryRead.current === 'spaces') {
                    setError('')
                    setMessage('')
                  }
                }}
                onChange={(next) => {
                  if (next === space) return
                  changeTarget('')
                  setSpace(next)
                  listProjects(next)
                }}
              />
            )}
            {projects && projects.length > 0 && (
              <Select
                value={projects.some((p) => p.id === target) ? target : ''}
                aria-label="我的线上项目"
                className="max-w-full"
                options={[
                  { value: '', label: '选择项目' },
                  ...projects.map((p) => ({ value: p.id, label: p.title || p.id })),
                ]}
                onChange={changeTarget}
                disabled={busy}
              />
            )}
            {known.length > 0 && (
              <Select
                aria-label="已关联的项目"
                value={known.some((k) => k.target === target) ? target : ''}
                className="max-w-full"
                options={[
                  { value: '', label: '已关联的项目' },
                  ...known.map((k) => ({ value: k.target })),
                ]}
                onChange={changeTarget}
                disabled={busy}
              />
            )}
          </div>
          {preview && (
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={fieldId + '-direction'} className="text-xs text-ink-muted">
                同步方向
              </label>
              <Select
                id={fieldId + '-direction'}
                aria-label="同步方向"
                value={direction}
                disabled={busy}
                options={[
                  { value: 'both', label: '双向同步' },
                  { value: 'pull', label: '线上 → Plein' },
                  { value: 'push', label: 'Plein → 线上' },
                ]}
                onChange={(value) => changeDirection(value as SyncDirection)}
              />
              {direction !== 'push' && (
                <Button
                  variant="quiet"
                  size="sm"
                  aria-expanded={showAssets}
                  disabled={busy}
                  onClick={() => setShowAssets(!showAssets)}
                >
                  选择相关素材
                </Button>
              )}
            </div>
          )}
          {preview && showAssets && direction !== 'push' && (
            <MediaTransfer
              key={mediaTarget(preview).target}
              canvasId={canvasId}
              target={mediaTarget(preview)}
              busy={busy}
              direction="pull"
              onImport={(items) => importFromProject([], items)}
            />
          )}
          <ExternalWatchControl
            canvasId={canvasId}
            direction={direction}
            resolvedTarget={preview?.resolvedTarget}
            target={preview ? { provider: preview.provider, target: preview.target } : undefined}
          />
          {preview && canvasChannels[preview.provider].publish && direction !== 'pull' && (
            <PublishMedia
              busy={busy}
              onPublish={(localAssetId) => {
                const ref = { provider: preview.provider, target: preview.target }
                void run('正在上传素材…', async (signal) => {
                  setPreview(null)
                  const receipt = await publishMedia(canvasId, ref, localAssetId)
                  await refreshAfter(ref, signal, `素材已保存到线上节点 ${receipt.nodeId}`, {
                    localId: null,
                    remoteId: receipt.nodeId,
                  })
                })
              }}
            />
          )}
          {!preview && !busy && !error && (
            <p className="text-xs text-ink-muted">
              一键导入会添加新增节点和全部可用素材。已关联节点的修改可在差异列表中处理。
            </p>
          )}
          <p role="status" className="text-xs text-ink-muted empty:hidden">
            {message}
          </p>
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          {/需要登录|未登录|请先登录/.test(error) && (
            <ExternalSignIn
              key={JSON.stringify([canvasId, provider, space, target])}
              canvasId={canvasId}
              provider={provider}
              onReady={() => {
                if (retryRead.current === 'spaces') listSpaces()
                else if (retryRead.current === 'projects' || !target.trim()) listProjects()
                else
                  void run('账号已连接，正在比对节点…', (signal) =>
                    read({ provider, target: target.trim() }, signal),
                  )
              }}
            />
          )}
          {targets.isError && (
            <p className="text-xs text-ink-muted">已关联项目暂时无法读取，可手动输入项目链接。</p>
          )}
        </form>
        {preview && preview.rows.length > 0 && (
          <ReviewList
            rows={preview.rows}
            visible={visible}
            row={row}
            filter={filter}
            scope={scope}
            busy={busy}
            onFilter={(value) => {
              setNavigation(null)
              setFilter(value)
            }}
            onScope={(value) => {
              setNavigation(null)
              setScope(value)
            }}
            onSelect={(id) => {
              setNavigation(null)
              setSelected(id)
            }}
            onImport={
              direction === 'push' ? undefined : (rows) => importFromProject(rows, 'selected')
            }
          >
            {row && (
              <RowDetails
                key={row.rowId + row.revision}
                row={row}
                direction={direction}
                rows={preview.rows}
                busy={busy}
                onApply={apply}
                navigation={navigation}
                onSource={inspectSource}
                onBack={returnFromSource}
                onLocate={(id) => {
                  const active = useCanvas.getState()
                  if (active.canvasId !== canvasId || !active.engine?.doc.has(id)) {
                    setPreview(null)
                    setError('这张卡已离开当前画布，请重新读取差异。')
                    return
                  }
                  active.engine.selection.set([id])
                  active.engine.zoomToFit([id])
                  onClose()
                }}
              >
                {(!showAssets || direction === 'push') &&
                  row.remoteId &&
                  row.remote &&
                  row.kind !== 'text' && (
                    <MediaTransfer
                      key={direction}
                      canvasId={canvasId}
                      target={mediaTarget(preview)}
                      nodeId={row.remoteId}
                      busy={busy}
                      direction={direction}
                      onImport={(items) => importFromProject([], items)}
                      onReplace={replace}
                    />
                  )}
              </RowDetails>
            )}
          </ReviewList>
        )}
      </div>
    </Modal>
  )
}
