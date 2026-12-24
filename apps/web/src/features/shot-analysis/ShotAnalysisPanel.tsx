import type { Engine } from '@plein/canvas-core'
import { adoptResultManually, setParams } from '@plein/doc'
import {
  SHOT_ANALYSIS_TYPE,
  ShotAnalysisManifest,
  shotAnalysisNode,
  shotAnalysisRanges,
} from '@plein/nodes'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { api, assetUrls } from '../../api/client'
import { readUnlessSyncPending } from '../../api/syncPending'
import { useDocVersion } from '../../canvas/hooks'
import { formatTimecode } from '../../canvas/media'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { EmptyState } from '../../ui/EmptyState'
import { stampTime } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { Modal, ModalHeader } from '../../ui/Modal'
import { Select } from '../../ui/Select'
import { cancelNode, runNode } from '../runs/run'
import {
  analysisInputAssetId,
  analysisManifest,
  parseAnalysisCuts,
  placeAnalysisAssets,
} from './model'

export function ShotAnalysisPanel({
  engine,
  id,
  onClose,
}: {
  engine: Engine
  id: string
  onClose(): void
}) {
  useDocVersion(engine.doc)
  const el = engine.doc.get(id)
  const [selected, setSelected] = useState<string>()
  const [error, setError] = useState<string>()
  const [starting, setStarting] = useState(false)
  const startingRef = useRef(false)
  const mounted = useRef(true)
  const viewEpoch = useRef(0)
  const busy = starting || el?.run?.status === 'running' || el?.run?.status === 'queued'
  const readOnly = engine.doc.readOnly || el?.locked === true
  const report = analysisManifest(engine.doc, id, selected)
  const adopted = !!report && el?.adopted === report.result.id
  const candidates =
    el?.results?.filter(
      (result) =>
        result.port === 'analysis' &&
        result.value.type === 'json' &&
        ShotAnalysisManifest.safeParse(result.value.value).success,
    ) ?? []
  useEffect(() => {
    if (el?.nodeType !== SHOT_ANALYSIS_TYPE) onClose()
  }, [el?.nodeType, onClose])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const start = async (patch?: Record<string, unknown>) => {
    if (startingRef.current || readOnly || busy) return
    startingRef.current = true
    setStarting(true)
    setError(undefined)
    const epoch = viewEpoch.current
    try {
      if (
        useCanvas.getState().engine !== engine ||
        useCanvas.getState().shotAnalysis !== id ||
        engine.doc.readOnly ||
        engine.doc.get(id)?.nodeType !== SHOT_ANALYSIS_TYPE
      )
        throw new Error('目标已变化，未开始拉片')
      if (patch) {
        engine.doc.undo.stopCapturing()
        setParams(engine.doc, id, patch)
        engine.doc.undo.stopCapturing()
      }
      const canvasId = useCanvas.getState().canvasId
      if (!canvasId) throw new Error('演示画布不能运行节点，请在首页新建画布')
      const expectedParams = JSON.stringify(
        shotAnalysisNode.params.parse(engine.doc.get(id)?.params),
      )
      const expectedSource = analysisInputAssetId(engine.doc, id)
      let inputHash: string | undefined
      // Wait briefly for the document update to reach the server, then bind this request to it.
      for (let attempt = 0; attempt < 4; attempt++) {
        // 服务端还没追平本机文档（sync_pending）按「还没读到」处理，和下面的等待重试一并走
        const preview = await readUnlessSyncPending(api.nodeInput(canvasId, id))
        const context = useCanvas.getState()
        if (
          !mounted.current ||
          epoch !== viewEpoch.current ||
          context.engine !== engine ||
          context.canvasId !== canvasId ||
          context.shotAnalysis !== id ||
          engine.doc.readOnly ||
          engine.doc.get(id)?.locked ||
          JSON.stringify(shotAnalysisNode.params.parse(engine.doc.get(id)?.params)) !==
            expectedParams ||
          analysisInputAssetId(engine.doc, id) !== expectedSource
        )
          throw new Error('画布或输入已变化，未开始拉片')
        if (
          preview?.status === 'ready' &&
          preview.inputHash &&
          JSON.stringify(shotAnalysisNode.params.parse(preview.params)) === expectedParams &&
          preview.inputs.video?.length === 1 &&
          preview.inputs.video[0]?.assetId === expectedSource
        ) {
          inputHash = preview.inputHash
          break
        }
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      if (!inputHash) throw new Error('拉片输入尚未同步或不可用，请检查原视频后重试')
      const runId = await runNode(id, { expect: inputHash })
      if (
        runId &&
        mounted.current &&
        useCanvas.getState().engine === engine &&
        useCanvas.getState().shotAnalysis === id &&
        epoch === viewEpoch.current
      )
        setSelected(undefined)
    } catch (error) {
      setError((error as Error).message)
    } finally {
      startingRef.current = false
      setStarting(false)
    }
  }
  return (
    <Modal label="本地拉片" onClose={onClose} isolateKeys size="lg">
      <ModalHeader
        title="本地拉片"
        meta={
          report
            ? `${report.manifest.scenes.length} 个镜头 · ${formatTimecode(report.manifest.duration)}`
            : '在本机检测，不调用模型'
        }
        onClose={onClose}
      >
        {busy ? (
          <Button variant="secondary" disabled={readOnly} onClick={() => void cancelNode(id)}>
            取消处理
          </Button>
        ) : report ? (
          <Button
            variant="secondary"
            disabled={readOnly}
            onClick={() => void start({ cutPlan: undefined, clips: false, audio: false })}
          >
            重新检测切点
          </Button>
        ) : null}
      </ModalHeader>
      <div className="min-h-0 overflow-y-auto p-5">
        {readOnly && (
          <p className="ui-help mb-3">当前只读：可以查看已有清单，不能编辑、处理或放入画布。</p>
        )}
        {busy && (
          <p role="status" className="ui-help mb-3">
            {el?.run?.message ?? '正在本机处理，关闭面板后会继续。'}
          </p>
        )}
        {(error || el?.run?.error) && (
          <p role="alert" className="ui-help mb-3 text-danger">
            {error ?? el?.run?.error}
          </p>
        )}
        {candidates.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Select
              aria-label="拉片清单版本"
              value={report?.result.id ?? selected ?? ''}
              options={candidates.map((result, index) => ({
                value: result.id,
                label: `清单 ${index + 1} · ${stampTime(result.at)}`,
              }))}
              onChange={(value) => {
                viewEpoch.current++
                setSelected(value)
              }}
            />
            {report && (
              <Button
                variant="secondary"
                disabled={readOnly || busy || adopted}
                title="采用后，连到这个节点的下游使用这份清单"
                onClick={() => adoptResultManually(engine.doc, id, report.result.id)}
              >
                {adopted ? '已采用' : '采用此清单'}
              </Button>
            )}
            {report && (
              <Button
                variant="secondary"
                className="ml-auto"
                title="让模型描述所选镜头，并转为分镜草稿；开始前会先核对费用"
                onClick={() =>
                  useCanvas
                    .getState()
                    .openAiAnalysis({ kind: 'local', nodeId: id, resultId: report.result.id })
                }
              >
                <Icon name="wand" />
                AI 拉片
              </Button>
            )}
          </div>
        )}
        {report ? (
          <Report
            key={report.result.id}
            engine={engine}
            id={id}
            report={report}
            busy={busy}
            readOnly={readOnly}
            onRun={start}
          />
        ) : (
          <EmptyState
            title={selected ? '这份拉片清单已移除或无法读取' : '还没有拉片结果'}
            icon="video"
            wide
            hint="把一段视频连到这个节点，再点「检测切点」。会按画面变化拆成镜头并取出关键帧，保存为新素材。视频最长 10 分钟、512 MB，最多 100 个镜头。"
            action={
              !busy && (
                <Button variant="primary" disabled={readOnly} onClick={() => void start()}>
                  检测切点
                </Button>
              )
            }
          />
        )}
      </div>
    </Modal>
  )
}

function Report({
  engine,
  id,
  report,
  busy,
  readOnly,
  onRun,
}: {
  engine: Engine
  id: string
  report: NonNullable<ReturnType<typeof analysisManifest>>
  busy: boolean
  readOnly: boolean
  onRun(patch: Record<string, unknown>): Promise<void>
}) {
  const { manifest, result } = report
  const [cuts, setCuts] = useState(
    manifest.scenes
      .slice(1)
      .map((scene) => Number(scene.start.toFixed(6)))
      .join(', '),
  )
  const [clips, setClips] = useState(false)
  const [audio, setAudio] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [error, setError] = useState<string>()
  const base = useRef(JSON.stringify(engine.doc.get(id)?.params))
  const cutsId = useId()
  const disabled = readOnly || busy
  const selectedIds = manifest.scenes
    .filter((scene) => picked.has(scene.id))
    .map((scene) => scene.id)
  const run = async () => {
    setError(undefined)
    try {
      if (useCanvas.getState().engine !== engine || useCanvas.getState().shotAnalysis !== id)
        throw new Error('画布已切换，请重新打开清单')
      if (JSON.stringify(engine.doc.get(id)?.params) !== base.current)
        throw new Error('拉片设置已变化，请重新载入切点后再处理')
      if (analysisInputAssetId(engine.doc, id) !== manifest.source.assetId)
        throw new Error('原视频已变化，请重新检测切点')
      const points = parseAnalysisCuts(cuts, manifest.duration)
      if (
        clips &&
        shotAnalysisRanges(manifest.duration, points).some(
          (range) => range.end - range.start < 1 / 30 - 0.000000001,
        )
      )
        throw new Error('提取视频片段时，每段必须至少 1/30 秒；更短区间可只提取关键帧')
      const pending = onRun({
        cutPlan: { sourceAssetId: manifest.source.assetId, points },
        clips,
        audio,
      })
      base.current = JSON.stringify(engine.doc.get(id)?.params)
      await pending
    } catch (error) {
      setError((error as Error).message)
    }
  }
  const place = (kind: 'frames' | 'clips' | 'audio') => {
    setError(undefined)
    try {
      if (useCanvas.getState().engine !== engine || useCanvas.getState().shotAnalysis !== id)
        throw new Error('画布已切换，请重新打开清单')
      const ids = placeAnalysisAssets(engine.doc, id, result.id, selectedIds, kind)
      engine.selection.set(ids)
      useCanvas.getState().notify(`已放入 ${ids.length} 份素材，可一次撤销`)
    } catch (error) {
      setError((error as Error).message)
    }
  }
  return (
    <div>
      <div className="mb-4 rounded-xl border border-line p-3">
        <label className="ui-label mb-1 block" htmlFor={cutsId}>
          切点（秒数或时间码，逗号分隔；留空表示整段）
        </label>
        <textarea
          id={cutsId}
          rows={manifest.scenes.length > 24 ? 3 : 1}
          className="ui-input w-full"
          value={cuts}
          disabled={disabled}
          onChange={(event) => setCuts(event.target.value)}
        />
        <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
          <label
            className="flex items-center gap-2"
            title="片段按 30 fps 重新编码，每段至少 1/30 秒，时长误差最多一帧"
          >
            <input
              type="checkbox"
              checked={clips}
              disabled={disabled}
              onChange={(event) => setClips(event.target.checked)}
            />
            提取视频片段
          </label>
          <label className="flex items-center gap-2" title="原音轨包含对白、音乐和环境声">
            <input
              type="checkbox"
              checked={audio}
              disabled={disabled}
              onChange={(event) => setAudio(event.target.checked)}
            />
            提取原音轨
          </label>
          <Button
            variant="quiet"
            className="ml-auto"
            disabled={disabled}
            onClick={() => {
              setCuts(
                manifest.scenes
                  .slice(1)
                  .map((scene) => Number(scene.start.toFixed(6)))
                  .join(', '),
              )
              base.current = JSON.stringify(engine.doc.get(id)?.params)
              setError(undefined)
            }}
          >
            重新载入切点
          </Button>
          <Button variant="primary" disabled={disabled} onClick={() => void run()}>
            按这些切点处理
          </Button>
        </div>
      </div>
      {error && (
        <p role="alert" className="ui-help mb-3 text-danger">
          {error}
        </p>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          onClick={() => setPicked(new Set(manifest.scenes.map((scene) => scene.id)))}
        >
          全选镜头
        </Button>
        <Button variant="quiet" disabled={!selectedIds.length} onClick={() => setPicked(new Set())}>
          清空选择
        </Button>
        <span className="text-xs text-ink-subtle tabular-nums">
          已选 {selectedIds.length} / {manifest.scenes.length}
        </span>
        <Button
          variant="secondary"
          disabled={disabled || !selectedIds.length}
          onClick={() => place('frames')}
        >
          放入关键帧
        </Button>
        <Button
          variant="secondary"
          disabled={
            disabled ||
            !selectedIds.some((scene) => manifest.scenes.find((item) => item.id === scene)?.clip)
          }
          onClick={() => place('clips')}
        >
          放入视频片段
        </Button>
        {manifest.audio && (
          <Button variant="secondary" disabled={disabled} onClick={() => place('audio')}>
            放入原音轨
          </Button>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {manifest.scenes.map((scene, index) => (
          <section key={scene.id} className="overflow-hidden rounded-xl border border-line">
            <label className="flex items-center gap-2 p-3 text-sm">
              <input
                type="checkbox"
                aria-label={`选择镜头 ${index + 1}`}
                checked={picked.has(scene.id)}
                onChange={(event) =>
                  setPicked((previous) => {
                    const next = new Set(previous)
                    if (event.target.checked) next.add(scene.id)
                    else next.delete(scene.id)
                    return next
                  })
                }
              />
              镜头 {index + 1} · {formatTimecode(scene.start)} — {formatTimecode(scene.end)}
            </label>
            <img
              className="aspect-video w-full bg-surface-2 object-contain"
              loading="lazy"
              src={assetUrls.original(scene.frame.assetId)}
              alt={`镜头 ${index + 1} 关键帧`}
            />
            <div
              className="px-3 py-2 text-xs text-ink-muted"
              title={`采样 ${scene.frame.at.toFixed(3)} 秒${
                scene.frame.actualAt === undefined
                  ? ''
                  : `，实际帧 ${scene.frame.actualAt.toFixed(3)} 秒`
              }`}
            >
              关键帧 {formatTimecode(scene.frame.actualAt ?? scene.frame.at)}
            </div>
            {scene.clip && (
              <ClipVideo
                src={assetUrls.original(scene.clip.assetId)}
                label={`镜头 ${index + 1} 片段`}
              />
            )}
          </section>
        ))}
      </div>
      <div className="mt-4 space-y-1">
        {manifest.notes.map((note) => (
          <p key={note} className="ui-help">
            {note}
          </p>
        ))}
      </div>
    </div>
  )
}

/** 片段预览：来源由 effect 写入并在卸载 / 换源时释放；StrictMode 重放 effect 后来源会回填。 */
function ClipVideo({ src, label }: { src: string; label: string }) {
  const video = useRef<HTMLVideoElement>(null)
  useLayoutEffect(() => {
    const element = video.current
    if (!element) return
    element.src = src
    return () => {
      element.pause()
      element.removeAttribute('src')
      element.load()
    }
  }, [src])
  return (
    <video
      ref={video}
      className="aspect-video w-full bg-surface-2"
      controls
      muted
      playsInline
      preload="none"
      aria-label={label}
    />
  )
}
