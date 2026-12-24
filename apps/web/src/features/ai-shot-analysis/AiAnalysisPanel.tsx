import type { Engine } from '@plein/canvas-core'
import {
  AiSceneRequest,
  AiSummaryRequest,
  AiSummaryResult,
  AI_SCENE_TYPE,
  isAiAnalysisType,
  type AiDraftReference,
} from '@plein/nodes'
import type { Catalog, JobInfo, PreparedInput } from '@plein/protocol'
import { useEffect, useRef, useState } from 'react'
import { api, assetUrls } from '../../api/client'
import { useDocVersion } from '../../canvas/hooks'
import { formatTimecode } from '../../canvas/media'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { useSession } from '../../stores/session'
import { Button } from '../../ui/Button'
import { EmptyState } from '../../ui/EmptyState'
import { relativeTime } from '../../ui/format'
import { Input } from '../../ui/Input'
import { Modal, ModalHeader } from '../../ui/Modal'
import { Select } from '../../ui/Select'
import { analysisManifest } from '../shot-analysis/model'
import type { AiAnalysisTarget } from './AiAnalysisEditor'
import {
  aiModels,
  createScenePlan,
  createSummaryPlan,
  convertAiDrafts,
  draftReference,
  pollJob,
  sameReportOrigin,
} from './model'

const wait = () => new Promise((resolve) => setTimeout(resolve, 250))
const supportsStructured = (catalog: Catalog | null, ref: string) =>
  catalog?.providers.some((provider) =>
    provider.models.some(
      (model) =>
        `${provider.id}:${model.id}` === ref &&
        !model.agentOnly &&
        model.features?.includes('structured'),
    ),
  ) === true
const JOB_STATUS: Record<JobInfo['status'], string> = {
  queued: '排队中',
  running: '分析中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
}
type Preview = { id: string; input: PreparedInput; snapshot: string }
export function AiAnalysisPanel({
  engine,
  target,
  onClose,
}: {
  engine: Engine
  target: AiAnalysisTarget
  onClose(): void
}) {
  useDocVersion(engine.doc)
  const canvasId = useCanvas((state) => state.canvasId)
  const principal = useSession((state) => state.info?.principal)
  const catalog = useCatalog((state) => state.catalog)
  const [model, setModel] = useState('')
  const [summaryModel, setSummaryModel] = useState('')
  const [focus, setFocus] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [plan, setPlan] = useState<string[]>(target.kind === 'node' ? [target.nodeId] : [])
  const [previews, setPreviews] = useState<Preview[]>([])
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState<{ nodeId: string; runId: string }>()
  const alive = useRef(true)
  const stop = useRef(false)
  const epoch = useRef(0)
  const busyRef = useRef(false)
  const targetKey = JSON.stringify(target)
  const readonly =
    engine.doc.readOnly ||
    !canvasId ||
    !principal ||
    principal.role === 'viewer' ||
    (target.kind === 'node' && !!engine.doc.get(target.nodeId)?.locked)
  const current = () =>
    alive.current &&
    useCanvas.getState().engine === engine &&
    useCanvas.getState().canvasId === canvasId &&
    JSON.stringify(useCanvas.getState().aiAnalysis) === targetKey
  const writable = () =>
    current() &&
    !engine.doc.readOnly &&
    !(target.kind === 'node' && engine.doc.get(target.nodeId)?.locked) &&
    useSession.getState().info?.principal?.role !== 'viewer' &&
    !!useSession.getState().info?.principal
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      stop.current = true
    }
  }, [])
  const local =
    target.kind === 'local'
      ? analysisManifest(engine.doc, target.nodeId, target.resultId)
      : undefined
  const selectedNode = target.kind === 'node' ? engine.doc.get(target.nodeId) : undefined
  const sceneRequest = AiSceneRequest.safeParse(selectedNode?.params?.request)
  const summaryRequest = AiSummaryRequest.safeParse(selectedNode?.params?.request)
  const base = local
    ? {
        origin: { canvasId: canvasId ?? '', nodeId: target.nodeId, resultId: local.result.id },
        scenes: local.manifest.scenes,
        total: local.manifest.scenes.length,
      }
    : sceneRequest.success
      ? {
          origin: sceneRequest.data.scope.origin,
          scenes: [sceneRequest.data.scope.scene],
          total: sceneRequest.data.scope.totalScenes,
        }
      : summaryRequest.success
        ? {
            origin: summaryRequest.data.drafts[0]!.value.request.scope.origin,
            scenes: summaryRequest.data.drafts.map((d) => d.value.request.scope.scene),
            total: summaryRequest.data.drafts[0]!.value.request.scope.totalScenes,
          }
        : undefined
  // 镜号按来源清单里的顺序；清单已移除时没有可靠的镜号
  const source =
    local ??
    (base ? analysisManifest(engine.doc, base.origin.nodeId, base.origin.resultId) : undefined)
  const shotName = (sceneId: string | undefined) => {
    const index = source?.manifest.scenes.findIndex((scene) => scene.id === sceneId) ?? -1
    return index >= 0 ? `镜头 ${index + 1}` : '镜头'
  }
  const sceneIdOf = (nodeId: string) => {
    const request = AiSceneRequest.safeParse(engine.doc.get(nodeId)?.params?.request)
    return request.success ? request.data.scope.scene.id : undefined
  }
  const refs: AiDraftReference[] = []
  if (base && canvasId)
    for (const node of engine.doc.elements()) {
      if (node.nodeType !== AI_SCENE_TYPE) continue
      for (const result of node.results ?? []) {
        const ref = draftReference(engine.doc, canvasId, node.id, result.id)
        if (ref && sameReportOrigin(ref.value.request.scope.origin, base.origin)) refs.push(ref)
      }
    }
  const chosen = refs.filter((ref) => selected.has(`${ref.origin.nodeId}/${ref.origin.resultId}`))
  const invalidate = () => {
    epoch.current++
    setPlan([])
    setPreviews([])
  }
  const action = async (work: () => Promise<void> | void) => {
    if (!writable() || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setMessage('')
    try {
      await work()
    } catch (error) {
      if (current()) setMessage((error as Error).message)
    } finally {
      busyRef.current = false
      if (current()) setBusy(false)
    }
  }
  const makePlan = () =>
    action(async () => {
      if (!catalog || !canvasId || !local || target.kind !== 'local')
        throw new Error('拉片清单不可用')
      const ids = await createScenePlan(
        engine.doc,
        catalog,
        canvasId,
        target.nodeId,
        target.resultId,
        [...picked],
        model,
        focus,
        writable,
      )
      if (!current()) return
      setPlan(ids)
      setPreviews([])
      setMessage('分析已准备好，还没有调用模型。核对输入与费用后再开始。')
    })
  const preview = () =>
    action(async () => {
      if (!canvasId || !plan.length) return
      const version = epoch.current
      const result: Preview[] = []
      for (const id of plan) {
        const snapshot = JSON.stringify(engine.doc.get(id)?.params)
        let input: PreparedInput | undefined
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const next = await api.nodeInput(canvasId, id)
            if (JSON.stringify(next.params) === snapshot) {
              input = next
              break
            }
          } catch (error) {
            if (attempt === 3) throw error
          }
          await wait()
        }
        if (
          !input ||
          !current() ||
          epoch.current !== version ||
          JSON.stringify(engine.doc.get(id)?.params) !== snapshot
        )
          throw new Error('分析内容已变化，请重新核对输入与费用')
        result.push({ id, input, snapshot })
      }
      setPreviews(result)
    })
  const run = () =>
    action(async () => {
      if (
        !canvasId ||
        !previews.length ||
        previews.some((row) => row.input.status !== 'ready' || !row.input.inputHash)
      )
        return
      stop.current = false
      const approved = previews
      const remaining = new Set(approved.map((row) => row.id))
      try {
        for (const row of approved) {
          if (!writable() || stop.current) break
          if (JSON.stringify(engine.doc.get(row.id)?.params) !== row.snapshot)
            throw new Error('分析内容已修改，剩余镜头未提交，请重新核对输入与费用')
          const started = await api.runNode(canvasId, row.id, { expect: row.input.inputHash })
          remaining.delete(row.id)
          if (!current()) break
          setActive({ nodeId: row.id, runId: started.runId })
          // 按精确作业 ID 等它结束：不再从最近一条推断，同节点的新作业也不会误判成“已变化”。
          const job = await pollJob(started.runId, {
            read: (id) => api.canvasJob(canvasId, id),
            alive: current,
          })
          if (!current()) break
          if (job) {
            const submitted =
              job.submissionHistory?.filter((item) => item.kind === 'submit_started').length ?? 0
            setMessage(
              `${shotName(sceneIdOf(row.id))}：${JOB_STATUS[job.status]}，已提交 ${submitted} 次`,
            )
            const unsettled =
              ['submit_unknown', 'remote_pending', 'fetch_failed'].includes(
                job.recovery?.state ?? '',
              ) && !job.recovery?.dismissed
            if (job.status === 'failed' && !unsettled) remaining.add(row.id)
            if (unsettled) {
              stop.current = true
              setMessage('这次提交需要核查，剩余镜头未提交。请先在任务面板处理，避免重复计费。')
            }
          } else {
            // 没读到这次作业：状态未知，不能当成失败，也不能继续提交剩余作业。
            stop.current = true
            setMessage('没有读到这次任务的状态，剩余镜头未提交。请在任务面板确认是否已提交。')
          }
          setActive(undefined)
        }
      } finally {
        if (current()) {
          setPlan([...remaining])
          setPreviews([])
        }
      }
    })
  const summaries =
    selectedNode?.nodeType && isAiAnalysisType(selectedNode.nodeType)
      ? (selectedNode.results ?? [])
      : [...engine.doc.elements()]
          .filter((node) => node.nodeType === 'plein/shot-summary-draft')
          .flatMap((node) => node.results ?? [])
  const summaryPlan = plan.length > 0 && plan.every((id) => !sceneIdOf(id))
  const modelOptions = (vision: boolean) => [
    { value: '', label: '选择模型' },
    ...aiModels(catalog, vision).map((item) => ({
      value: item.ref,
      label: supportsStructured(catalog, item.ref)
        ? item.title
        : `${item.title}（不支持结构化输出）`,
      disabled: !supportsStructured(catalog, item.ref),
    })),
  ]
  const modelTitle = (ref: string) =>
    aiModels(catalog, false).find((item) => item.ref === ref)?.title ?? ref.split(':').at(-1)!
  return (
    <Modal label="AI 拉片" onClose={onClose} isolateKeys size="lg">
      <ModalHeader title="AI 拉片" onClose={onClose} />
      <div className="ui-scrollbar min-h-0 space-y-6 overflow-y-auto p-5">
        <p className="ui-help">
          选镜头让模型描述画面，再汇总或转为分镜草稿。每次最多 3 个镜头，每个镜头只发送 1
          张关键帧，不发送声音和完整视频；描述由模型给出，使用前请核对。
        </p>
        {readonly && (
          <p role="status" className="ui-help">
            当前只读：可以查看已有分析，不能新建分析或转为分镜。
          </p>
        )}
        {message && (
          <p role="status" className="rounded-lg bg-surface-2 px-3 py-2 text-sm">
            {message}
          </p>
        )}
        {!base ? (
          <EmptyState
            icon="warning"
            title="来源清单已不可用"
            hint="请从本地拉片清单重新打开 AI 拉片。"
          />
        ) : (
          <section aria-label="逐镜分析" className="space-y-3">
            <h3 className="flex items-baseline gap-2 text-sm font-medium">
              逐镜分析
              <span className="text-xs font-normal text-ink-subtle">
                {target.kind === 'local'
                  ? `共 ${base.total} 个镜头 · 已选 ${picked.size} / 3`
                  : `共 ${base.total} 个镜头`}
              </span>
            </h3>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {base.scenes.map((scene) => (
                <label
                  key={scene.id}
                  className={`overflow-hidden rounded-lg border text-sm ${picked.has(scene.id) ? 'border-accent' : 'border-line'}`}
                >
                  <img
                    loading="lazy"
                    className="aspect-video w-full bg-surface-2 object-contain"
                    src={assetUrls.original(scene.frame.assetId)}
                    alt={`${shotName(scene.id)} 发送的关键帧`}
                    title={`关键帧取自 ${(scene.frame.actualAt ?? scene.frame.at).toFixed(3)} 秒`}
                  />
                  <span className="flex items-center gap-2 px-3 py-2">
                    {target.kind === 'local' && (
                      <input
                        type="checkbox"
                        disabled={readonly || busy || (picked.size >= 3 && !picked.has(scene.id))}
                        checked={picked.has(scene.id)}
                        onChange={(event) => {
                          invalidate()
                          setPicked((previous) => {
                            const next = new Set(previous)
                            if (event.target.checked) next.add(scene.id)
                            else next.delete(scene.id)
                            return next
                          })
                        }}
                      />
                    )}
                    <span className="min-w-0 truncate">{shotName(scene.id)}</span>
                    <span className="ml-auto flex-none text-xs text-ink-subtle tabular-nums">
                      {formatTimecode(scene.start)}–{formatTimecode(scene.end)}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {target.kind === 'local' && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="ui-field">
                    <span className="ui-label">分析模型</span>
                    <Select
                      className="w-full"
                      aria-label="分析模型"
                      value={model}
                      disabled={readonly || busy}
                      options={modelOptions(true)}
                      onChange={(value) => {
                        invalidate()
                        setModel(value)
                      }}
                    />
                  </div>
                  <label className="ui-field">
                    <span className="ui-label">分析重点（可选）</span>
                    <Input
                      maxLength={1000}
                      disabled={readonly || busy}
                      value={focus}
                      placeholder="如：构图、光线和人物情绪"
                      onChange={(event) => {
                        invalidate()
                        setFocus(event.target.value)
                      }}
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant={plan.length ? 'secondary' : 'primary'}
                    disabled={readonly || busy || !model || !picked.size || picked.size > 3}
                    onClick={() => void makePlan()}
                  >
                    准备分析
                  </Button>
                  <span className="ui-help">
                    {!picked.size
                      ? '先选 1–3 个镜头'
                      : !model
                        ? '再选一个分析模型'
                        : '这一步不调用模型，核对费用后再开始'}
                  </span>
                </div>
              </>
            )}
          </section>
        )}
        {(plan.length > 0 || active) && (
          <section
            aria-label="待确认的分析"
            className="space-y-3 rounded-xl border border-line p-4"
          >
            <h3 className="text-sm font-medium">
              {summaryPlan ? '待确认的汇总' : `待确认的分析 · ${plan.length} 个镜头`}
            </h3>
            {previews.map((row) => {
              const params = row.input.params
              const price = aiModels(catalog, false).find(
                (model) => model.ref === params.model,
              )?.price
              const sceneId = sceneIdOf(row.id)
              return (
                <div key={row.id} className="space-y-2 rounded-lg bg-surface-2 p-3 text-sm">
                  <p>
                    {sceneId ? shotName(sceneId) : '汇总'} · {row.input.model?.title ?? '未选模型'}{' '}
                    · {price ? `预估 ${price.amount} ${price.currency}` : '价格未知'}
                    {row.input.status === 'ready' ? '' : ' · 暂时不能开始'}
                  </p>
                  {row.input.blocked.map((issue) => (
                    <p key={JSON.stringify(issue)} className="text-danger">
                      {issue.message}
                    </p>
                  ))}
                  <details>
                    <summary className="cursor-pointer text-xs text-ink-muted">
                      查看实际输入
                    </summary>
                    <pre className="ui-scrollbar mt-2 max-h-72 overflow-auto text-xs break-all whitespace-pre-wrap">
                      {JSON.stringify(params, null, 2)}
                    </pre>
                  </details>
                </div>
              )
            })}
            {previews.length > 0 && (
              <p className="ui-help">实际费用由平台按用量结算，可能与预估不同。</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={previews.length ? 'secondary' : 'primary'}
                disabled={readonly || busy}
                onClick={() => void preview()}
              >
                {previews.length ? '重新核对' : '核对输入与费用'}
              </Button>
              <Button
                variant={previews.length ? 'primary' : 'secondary'}
                disabled={
                  readonly ||
                  busy ||
                  previews.length !== plan.length ||
                  previews.some((row) => row.input.status !== 'ready')
                }
                onClick={() => void run()}
              >
                开始分析（可能计费）
              </Button>
              {active && (
                <Button
                  variant="secondary"
                  disabled={readonly}
                  onClick={() => {
                    stop.current = true
                    if (canvasId)
                      void api.cancelNode(canvasId, active.nodeId, { runId: active.runId })
                  }}
                >
                  停止，剩余镜头不再提交
                </Button>
              )}
            </div>
          </section>
        )}
        <section className="space-y-3" aria-label="分析草稿">
          <h3 className="flex items-baseline gap-2 text-sm font-medium">
            分析草稿
            <span className="text-xs font-normal text-ink-subtle">
              {refs.length ? `已选 ${chosen.length} / 3` : ''}
            </span>
          </h3>
          {!refs.length && (
            <p className="ui-help">分析完成后在这里查看描述，再汇总或转为分镜草稿。</p>
          )}
          {refs.map((ref) => {
            const key = `${ref.origin.nodeId}/${ref.origin.resultId}`
            const at = engine.doc
              .get(ref.origin.nodeId)
              ?.results?.find((result) => result.id === ref.origin.resultId)?.at
            const { draft, request } = ref.value
            return (
              <div key={key} className="rounded-lg border border-line p-3 text-sm">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={selected.has(key)}
                    onChange={(event) =>
                      setSelected((previous) => {
                        const next = new Set(previous)
                        if (event.target.checked) next.add(key)
                        else next.delete(key)
                        return next
                      })
                    }
                  />
                  <span className="font-medium">{shotName(request.scope.scene.id)}</span>
                  <span className="min-w-0 truncate text-xs text-ink-subtle">
                    {modelTitle(request.modelRef)}
                    {at ? ` · ${relativeTime(at)}` : ''}
                  </span>
                </label>
                <p className="mt-2 whitespace-pre-wrap">{draft.description}</p>
                <DraftLines label="画面细节" lines={draft.visualDraft} />
                <DraftLines label="推测" lines={draft.inferences} />
                <DraftLines label="无法判断" lines={draft.unknowns} />
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs text-ink-muted">查看原始记录</summary>
                  <pre className="ui-scrollbar mt-2 max-h-72 overflow-auto text-xs break-all whitespace-pre-wrap">
                    {JSON.stringify(ref.value, null, 2)}
                  </pre>
                </details>
              </div>
            )
          })}
          {refs.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                disabled={readonly || busy || !chosen.length || chosen.length > 3}
                onClick={() =>
                  void action(() => {
                    if (!canvasId) return
                    const made = convertAiDrafts(engine.doc, canvasId, chosen)
                    engine.selection.set([made.board])
                    setMessage(
                      '已在画布上新建分镜草稿，每个镜头默认 5 秒，可以继续编辑；还没有生成画面。',
                    )
                  })
                }
              >
                转为分镜草稿
              </Button>
              <span className="ui-bar-sep" aria-hidden="true" />
              <Select
                aria-label="汇总模型"
                value={summaryModel}
                disabled={readonly || busy}
                options={modelOptions(false)}
                onChange={setSummaryModel}
              />
              <Button
                variant="secondary"
                disabled={readonly || busy || !chosen.length || chosen.length > 3 || !summaryModel}
                title="只发送所选草稿的文字，不发送图片；核对费用后再开始"
                onClick={() =>
                  void action(() => {
                    if (!catalog || !canvasId) return
                    const id = createSummaryPlan(
                      engine.doc,
                      catalog,
                      canvasId,
                      chosen,
                      summaryModel,
                      focus,
                    )
                    setPlan([id])
                    setPreviews([])
                  })
                }
              >
                准备汇总
              </Button>
            </div>
          )}
        </section>
        <section aria-label="汇总结果" className="space-y-2">
          {summaries.map((result) => {
            const parsed = AiSummaryResult.safeParse(
              result.value.type === 'json' ? result.value.value : undefined,
            )
            if (
              !parsed.success ||
              !base ||
              !sameReportOrigin(
                parsed.data.request.drafts[0]!.value.request.scope.origin,
                base.origin,
              )
            )
              return null
            const { draft } = parsed.data
            return (
              <div key={result.id} className="rounded-lg border border-line p-3 text-sm">
                <p className="flex items-baseline gap-2">
                  <span className="font-medium">汇总</span>
                  <span className="text-xs text-ink-subtle">
                    只依据 {parsed.data.request.drafts.length} 个镜头的描述，不代表整片
                  </span>
                </p>
                <p className="mt-2 whitespace-pre-wrap">{draft.summary}</p>
                <DraftLines label="推测" lines={draft.inferences} />
                <DraftLines label="无法判断" lines={draft.unknowns} />
              </div>
            )
          })}
        </section>
      </div>
    </Modal>
  )
}

function DraftLines({ label, lines }: { label: string; lines: readonly string[] }) {
  if (!lines.length) return null
  return (
    <p className="mt-1 text-xs text-ink-muted">
      <span className="text-ink-subtle">{label}：</span>
      {lines.join('；')}
    </p>
  )
}
