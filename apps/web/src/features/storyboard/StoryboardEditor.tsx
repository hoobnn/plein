import { composingKey } from '@plein/canvas-core/keyboard'
import type { Engine } from '@plein/canvas-core'
import { linkExistingShots, writeStoryboardShots } from '@plein/capabilities'
import {
  dropShot,
  newShotId,
  normalizeDialogue,
  SHOT_SIZES,
  type Shot,
  type ShotRole,
} from '@plein/nodes'
import { useEffect, useRef, useState } from 'react'
import { useDocVersion } from '../../canvas/hooks'
import { detachShot, expandedNodes, expandShots, nextBatchRole, planDiffs, shotsOf } from './model'
import type { StoryboardBatchRequest } from '@plein/protocol'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { confirmDialog, dialogOpen } from '../../ui/Dialog'
import { Icon } from '../../ui/icons'
import { Modal, ModalHeader } from '../../ui/Modal'
import { Select } from '../../ui/Select'
import { StoryboardSync } from './StoryboardSync'
import { AnimatePresence } from '../../ui/motion'
import { EmptyState } from '../../ui/EmptyState'
import { StoryboardReview } from './StoryboardReview'
import { BatchChecklist } from './BatchChecklist'
import { openAnimatic } from '../sequence/animatic'
import { AssetBindingSelect, DialogueCell } from './ShotBindings'
import { StoryboardDataGuard } from './StoryboardDataGuard'
import { storyboardDataProblem } from './dataRecovery'
import { SourceMappingPanel } from './SourceMappingPanel'
import { ShotControls } from './ShotControls'
import { ShotStatePanel } from './ShotStatePanel'
import { DurationCell, TextCell } from './StoryboardCells'
import { goalDurationCheck, type GoalDurationCheck } from '../creation-guide/productionGoalScope'
import { ShotFlow, ShotFlowHeader, ShotPromptDialog } from './ShotFlow'
import {
  createShotSceneIndex,
  shotScenes,
  storyboardPrep,
  storyboardSceneOptions,
  type PrepIssue,
} from './prepModel'
import { ShotPrepCount, StoryboardPrepPanel, syncShotPrepCount } from './StoryboardPrepPanel'
import { StoryboardPrepFilter } from './StoryboardPrepFilter'
import { StoryboardToolbar } from './StoryboardToolbar'

const seconds = (n?: number) => (n === undefined ? '不限' : `${n}`)
/** 没有制作目标的表不提示，避免给自由创作加噪音；范围不明确时说明为什么不比较。 */
function goalDurationNote(check: GoalDurationCheck) {
  switch (check.state) {
    case 'missing':
      return ''
    case 'unscoped':
      return '成片序列未明确，不比较目标时长'
    case 'concurrent':
      return '制作目标有并发修订，暂不比较时长'
    case 'unbounded':
      return '目标未限定时长'
    default: {
      const range = `目标 ${seconds(check.min)}–${seconds(check.max)} 秒`
      return check.state === 'within'
        ? `${range} · 计划在范围内`
        : `${range} · 计划${check.state === 'short' ? '偏短' : '偏长'}`
    }
  }
}

const splitNames = (text: string) =>
  text
    .split(/[、,，\s]+/)
    .map((s) => s.replace(/^@/, '').trim())
    .filter(Boolean)

/** 逐镜头分区编辑：叙事内容与生成提示词并列，窄窗口自动堆叠。 */
export function StoryboardEditor() {
  const engine = useCanvas((s) => s.engine)
  const id = useCanvas((s) => s.storyboard)
  const close = () => useCanvas.getState().openStoryboard(null)
  return (
    <AnimatePresence>
      {engine && id && engine.doc.get(id) && (
        <StoryboardDataGuard
          key={`${engine.doc.ydoc.guid}:${id}`}
          engine={engine}
          id={id}
          onClose={close}
        >
          <Editor engine={engine} id={id} onClose={close} />
        </StoryboardDataGuard>
      )}
    </AnimatePresence>
  )
}

function Editor({ engine, id, onClose }: { engine: Engine; id: string; onClose(): void }) {
  // 协作者改表格也能看到
  useDocVersion(engine.doc)
  const catalog = useCatalog((s) => s.catalog)
  const notify = useCanvas((s) => s.notify)
  const canvasId = useCanvas((s) => s.canvasId)
  const el = engine.doc.get(id)
  const readShots = () =>
    shotsOf(engine.doc.get(id)).map((s) => ({
      ...s,
      dialogue: normalizeDialogue(s.id, s.dialogue),
    }))
  const shots = readShots()
  const [pickedIds, setPicked] = useState<Set<string>>(new Set())
  // 镜头可能被本地或协作者删除，显示和批量范围均只计算当前计划中的选择。
  const picked = new Set(shots.filter((shot) => pickedIds.has(shot.id)).map((shot) => shot.id))
  const [syncScope, setSyncScope] = useState<string[] | null>(null)
  const [batchRequest, setBatchRequest] = useState<StoryboardBatchRequest | null>(null)
  const [mode, setMode] = useState<'edit' | 'review' | 'sources'>('edit')
  const [flowStage, setFlowStage] = useState<1 | 2 | 3>(1)
  const [layout, setLayout] = useState<'table' | 'cards'>(() => {
    try {
      return localStorage.getItem('plein:storyboard:layout') === 'cards' ? 'cards' : 'table'
    } catch {
      return 'table'
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem('plein:storyboard:layout', layout)
    } catch {
      /* 本地偏好不可用时仍可切换视图。 */
    }
  }, [layout])
  const [promptShot, setPromptShot] = useState<string | null>(null)
  const [controlShot, setControlShot] = useState<string | null>(null)
  const [stateShot, setStateShot] = useState<string | null>(null)
  const [structureError, setStructureError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [prepOpen, setPrepOpen] = useState(false)
  const [prepFolded, setPrepFolded] = useState<Set<string>>(new Set())
  const [sceneFilter, setSceneFilter] = useState('')
  const [missingOnly, setMissingOnly] = useState(false)
  const shotElements = useRef(new Map<string, HTMLElement>())
  const addButton = useRef<HTMLButtonElement>(null)
  const [focusTarget, setFocusTarget] = useState<{
    shotId: string | null
    description?: boolean
    field?: PrepIssue['field']
    assetName?: string
    dialogueId?: string
    review?: boolean
  } | null>(null)
  const [sourceUnitTarget, setSourceUnitTarget] = useState<string | null>(null)
  useEffect(() => {
    if (!focusTarget) return
    // 只消费本次定位；目标已被撤销或删除时，不在之后重做时补抢焦点。
    setFocusTarget(null)
    const article = focusTarget.shotId ? shotElements.current.get(focusTarget.shotId) : null
    let target: HTMLElement | null | undefined
    if (focusTarget.review && focusTarget.shotId) {
      const row = [...document.querySelectorAll<HTMLElement>('[data-shot-id]')].find(
        (node) => node.dataset.shotId === focusTarget.shotId,
      )
      target = row?.querySelector<HTMLElement>('button')
      row?.scrollIntoView({ block: 'center', inline: 'nearest' })
    } else if (focusTarget.field && focusTarget.shotId) {
      const labels = {
        description: '画面',
        characters: '出场',
        imagePrompt: '分镜图提示词',
        motionPrompt: '运动提示词',
        dialogue: '台词',
      } as const
      const fieldRoot = () => {
        if (!focusTarget.dialogueId) return article
        return [...(article?.querySelectorAll<HTMLElement>('[data-dialogue-id]') ?? [])].find(
          (node) => node.dataset.dialogueId === focusTarget.dialogueId,
        )
      }
      if (focusTarget.assetName) {
        const label = `${focusTarget.field === 'dialogue' ? '说话人' : '出场资产'}绑定：${focusTarget.assetName}`
        target = [...(fieldRoot()?.querySelectorAll<HTMLElement>('[aria-label]') ?? [])].find(
          (node) => node.getAttribute('aria-label') === label,
        )
      } else if (focusTarget.dialogueId) {
        target = fieldRoot()?.querySelector<HTMLElement>('textarea')
      } else {
        const selector = `[data-storyboard-field="${labels[focusTarget.field]}"] textarea`
        target = (article ?? document).querySelector<HTMLElement>(selector)
      }
    } else {
      target = focusTarget.shotId
        ? article?.querySelector<HTMLElement>(
            focusTarget.description
              ? '[data-storyboard-field="画面"] textarea'
              : layout === 'table'
                ? 'input[type="checkbox"]'
                : 'h3 button',
          )
        : addButton.current
    }
    if (!target) return
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [focusTarget, layout])
  const expanded = expandedNodes(engine, id)
  const diffs = planDiffs(engine, id)
  const prep = storyboardPrep(engine.doc, id, shots)
  const prepByShot = new Map(prep.shots.map((row) => [row.shotId, row]))
  const sceneIndex = createShotSceneIndex(engine.doc)
  const sceneOptions = storyboardSceneOptions(engine.doc, shots, sceneIndex)
  const sceneValue = sceneOptions.some((option) => option.key === sceneFilter) ? sceneFilter : ''
  const visibleShots = shots.filter(
    (shot) =>
      (!sceneValue ||
        shotScenes(engine.doc, shot, sceneIndex).some((scene) => scene.key === sceneValue)) &&
      (!missingOnly || (prepByShot.get(shot.id)?.missingCount ?? 0) > 0),
  )
  const visiblePicked = new Set(visibleShots.filter((shot) => picked.has(shot.id)).map((s) => s.id))
  const allCollapsed = visibleShots.length > 0 && visibleShots.every((s) => collapsed.has(s.id))
  const targets = picked.size ? shots.filter((s) => picked.has(s.id)) : shots
  const targetIds = targets.map((s) => s.id)
  /** 每个镜头有出入的字段数：表格改动后在行尾提示 */
  const diffCount = (shotId: string) =>
    (diffs.get(shotId) ?? []).reduce((n, d) => n + d.diffs.length, 0)
  const scopeDiffs = targetIds.reduce((n, sid) => n + diffCount(sid), 0)

  useEffect(() => {
    // 捕获阶段拦下按键：表格打开时画布的快捷键（删除、方向键等）不生效
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || useCanvas.getState().viewer) return
      if (
        !(e.target instanceof Element) ||
        !e.target.closest('[role="dialog"]')?.classList.contains('storyboard-editor')
      )
        return
      if (composingKey(e)) {
        e.stopPropagation()
        return
      }
      // 下拉触发器和菜单自己处理方向键、确认及 Esc，不能连带关闭分镜表。
      if (
        e.target instanceof HTMLTextAreaElement &&
        e.target.hasAttribute('data-source-original') &&
        e.key !== 'Escape'
      )
        return
      if (
        e.target instanceof Element &&
        (e.target.closest('.ui-select, .ui-menu') ||
          (e.target.closest('[aria-haspopup="menu"]') &&
            !((e.metaKey || e.ctrlKey) && ['z', 'y'].includes(e.key.toLowerCase()))))
      )
        return
      e.stopPropagation()
      const target = e.target instanceof HTMLElement ? e.target : null
      const typing =
        target?.isContentEditable ||
        target?.closest(
          'input, textarea, select, audio, video, [role="textbox"], [role="combobox"]',
        )
      const key = e.key.toLowerCase()
      const state = useCanvas.getState()
      if (
        !e.defaultPrevented &&
        !e.altKey &&
        (e.metaKey || e.ctrlKey) &&
        (key === 'z' || key === 'y') &&
        !typing &&
        !syncScope &&
        !batchRequest &&
        !controlShot &&
        !stateShot &&
        !promptShot &&
        !dialogOpen() &&
        !engine.doc.readOnly &&
        state.engine === engine &&
        state.canvasId === canvasId &&
        state.storyboard === id &&
        target?.closest('[role="dialog"]')?.classList.contains('storyboard-editor')
      ) {
        e.preventDefault()
        if (key === 'y' || e.shiftKey) engine.redo()
        else engine.undo()
      }
      // 差异面板或确认框开着时 Esc 关它们，不连带关掉表格
      if (
        e.key === 'Escape' &&
        !syncScope &&
        !batchRequest &&
        !controlShot &&
        !stateShot &&
        !promptShot &&
        !dialogOpen()
      )
        onClose()
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose, syncScope, batchRequest, controlShot, stateShot, promptShot, engine, id, canvasId])

  const writable = () =>
    !engine.doc.readOnly &&
    engine.doc.get(id)?.nodeType === 'plein/storyboard' &&
    !storyboardDataProblem(engine.doc.get(id)?.params?.shots)
  const write = (next: Shot[]) => {
    if (!writable()) {
      notify('分镜数据或可写状态已变化，本次修改未执行；请检查后重试')
      return
    }
    writeStoryboardShots(engine.doc, id, next)
  }
  const textValue = (
    shotId: string,
    key:
      | 'description'
      | 'lighting'
      | 'emotion'
      | 'characters'
      | 'sfx'
      | 'imagePrompt'
      | 'motionPrompt',
  ) => {
    const value = readShots().find((shot) => shot.id === shotId)?.[key]
    return Array.isArray(value) ? value.join('、') : (value ?? '')
  }
  // 文档订阅按帧通知；失焦和数字变更可在重绘前连续提交，合并时必须读最新文档。
  const patch = (shotId: string, p: Partial<Shot> | ((current: Shot) => Partial<Shot>)) =>
    write(
      readShots().map((s) =>
        s.id === shotId ? { ...s, ...(typeof p === 'function' ? p(s) : p), edited: true } : s,
      ),
    )
  const addShot = () => {
    setStructureError(null)
    if (engine.doc.readOnly) {
      setStructureError('画布已变为只读，本次添加未执行')
      return
    }
    setSceneFilter('')
    setMissingOnly(false)
    const current = readShots()
    const no = (current.at(-1)?.no ?? 0) + 1
    const shotId = newShotId()
    engine.doc.undo.stopCapturing()
    write([
      ...current,
      {
        id: shotId,
        no,
        duration: 5,
        shotSize: '中景',
        description: '',
        characters: [],
        emotion: '',
        lighting: '',
        sfx: '',
        dialogue: [],
        imagePrompt: '',
        motionPrompt: '',
        edited: true,
      },
    ])
    engine.doc.undo.stopCapturing()
    setMode('edit')
    setFocusTarget({ shotId, description: true })
  }
  /**
   * 删镜头：只从计划里去掉这一行。已经展开出来的节点和它们的产物留在画布上，
   * 只是标记成脱离计划、不再跟着表格更新；删行和标记在同一次撤销里。
   */
  const remove = async (shotId: string) => {
    const current = () => {
      const state = useCanvas.getState()
      return (
        state.engine === engine &&
        state.canvasId === canvasId &&
        state.storyboard === id &&
        engine.doc.get(id)?.nodeType === 'plein/storyboard' &&
        !storyboardDataProblem(engine.doc.get(id)?.params?.shots)
      )
    }
    if (!current()) return
    setStructureError(null)
    if (engine.doc.readOnly) {
      setStructureError('画布已变为只读，本次删除未执行')
      return
    }
    const shot = readShots().find((s) => s.id === shotId)
    if (!shot) return
    const nodeIds = () =>
      (expandedNodes(engine, id).get(shotId) ?? []).map((node) => node.id).sort()
    const snapshot = JSON.stringify([shot, nodeIds()])
    const nodes = nodeIds().length
    const no = shot.no
    if (nodes > 0) {
      const ok = await confirmDialog({
        title: `删除镜头 ${String(no ?? '').padStart(2, '0')}？`,
        message: `这个镜头已经展开成 ${nodes} 个节点。节点和它们的产物会保留在画布上，只是不再属于当前分镜表；按 Ctrl+Z 可以撤销这次删除。`,
        confirmLabel: '删除镜头',
        danger: true,
      })
      if (!ok) return
    }
    // 确认框内等待期间仍可能收到协作编辑或重新展开，不能删除未经核对的新内容。
    if (!current()) return
    if (engine.doc.readOnly) {
      setStructureError('画布已变为只读，本次删除未执行')
      return
    }
    if (snapshot !== JSON.stringify([readShots().find((s) => s.id === shotId), nodeIds()])) {
      setStructureError('镜头内容或展开结构已变化，本次删除未执行；请检查后重新删除')
      return
    }
    const latest = readShots()
    const index = latest.findIndex((s) => s.id === shotId)
    const next = dropShot(latest, shotId)
    engine.doc.undo.stopCapturing()
    engine.doc.ydoc.transact(() => {
      writeStoryboardShots(engine.doc, id, next.shots)
      detachShot(engine, id, shotId)
    }, engine.doc.origin)
    engine.doc.flush()
    engine.doc.undo.stopCapturing()
    if (mode === 'edit')
      setFocusTarget({ shotId: (next.shots[index] ?? next.shots[index - 1])?.id ?? null })
    notify(nodes ? `已删除镜头，${nodes} 个节点保留在画布上（Ctrl+Z 可撤销）` : '已删除镜头')
  }
  const filtering = !!sceneValue || missingOnly
  const scope = picked.size
    ? `选中的 ${picked.size} 个镜头${filtering && picked.size !== visiblePicked.size ? `，其中 ${visiblePicked.size} 个可见` : ''}`
    : filtering
      ? '全部镜头（含未显示）'
      : '全部镜头'

  const expand = (mode: 'new' | 'update') => {
    if (!writable()) return
    const { frames, created, updated, skipped, ambiguous, sequence } = expandShots(
      engine,
      id,
      targetIds,
      catalog,
      {
        mode,
      },
    )
    // 重名的角色卡没法判断分镜指的是哪一个，宁可不引用也不能引错
    if (ambiguous.length)
      notify(
        `画布上有重名的资产卡：${ambiguous.join('、')}。先改名或写清是哪一个，这次没有把它们写进提示词`,
      )
    if (mode === 'update')
      notify(
        updated
          ? `已给 ${updated} 个镜头补齐缺的节点（新建 ${created} 个）${skipped ? `，${skipped} 个结构完整没动` : ''}`
          : '这些镜头结构已经完整，已有节点一个参数都没改',
      )
    else {
      const already = targets.filter((s) => expanded.has(s.id)).length
      notify(
        frames.length
          ? `已展开 ${frames.length} 个镜头（${created} 个节点）${already ? `，${already} 个之前展开过，已跳过` : ''}`
          : '这些镜头都已展开过，要补齐用「同步到镜头」',
      )
    }
    if (sequence === 'ambiguous')
      notify('画布上有多个序列，镜头没有自动接入，请把镜头视频和配音连到要导出的那个序列')
    if (frames.length) {
      onClose()
      engine.zoomToFit([id, ...frames])
    }
  }
  const batch = (role: ShotRole, force = false) => {
    if (!writable()) return
    if (!canvasId) {
      notify('请先连接服务再检查批量清单')
      return
    }
    setBatchRequest({ shotIds: targetIds, role, reuseExisting: !force && !picked.size })
  }
  const locatePrep = (issue: PrepIssue) => {
    setPrepOpen(false)
    if (issue.assetId && engine.doc.has(issue.assetId)) {
      engine.selection.set([issue.assetId])
      engine.zoomToFit([issue.assetId])
      onClose()
      return
    }
    if (issue.sourceUnitId) {
      setMode('sources')
      setSourceUnitTarget(issue.sourceUnitId)
      return
    }
    if (!issue.shotId) return
    setSceneFilter('')
    setMissingOnly(false)
    if (issue.workbench) {
      // 工作台打开时会接管整个面板，直接把镜头交给它
      useCanvas.getState().openShotWorkbench({ boardId: id, shotId: issue.shotId })
      return
    }
    if (issue.category === 'review') {
      setMode('review')
      setFocusTarget({ shotId: issue.shotId, review: true })
      return
    }
    setMode('edit')
    const openCard = issue.field !== 'description'
    if (openCard) setLayout('cards')
    if (layout === 'cards' || openCard) {
      setCollapsed((previous) => {
        const next = new Set(previous)
        next.delete(issue.shotId!)
        return next
      })
    }
    if (layout === 'table' && issue.field === 'description') setFlowStage(1)
    setFocusTarget({
      shotId: issue.shotId,
      field: issue.field,
      assetName: issue.assetName,
      dialogueId: issue.dialogueId,
    })
  }

  const btn = 'ui-btn ui-btn-secondary'
  const planned = shots.reduce((t, s) => t + s.duration, 0)
  const goalNote = canvasId
    ? goalDurationNote(goalDurationCheck(engine.doc, canvasId, id, planned))
    : ''
  return (
    <Modal label="分镜表" onClose={onClose} size="xl" className="storyboard-editor">
      <ModalHeader
        title={el?.name ?? '分镜'}
        onClose={onClose}
        meta={
          <>
            <span className="ui-chip">
              {shots.length} 个镜头 · 计划 {planned} 秒
            </span>
            <button
              type="button"
              className="ui-chip cursor-pointer hover:brightness-110"
              aria-expanded={prepOpen}
              aria-controls="storyboard-prep-panel"
              onClick={() => setPrepOpen((open) => !open)}
            >
              {prep.count ? `准备 ${prep.count} 项` : '准备就绪'}
            </button>
            {mode !== 'edit' && (
              <span className="ui-chip" data-testid="storyboard-current-mode">
                当前：{mode === 'review' ? '审核镜头' : '剧情来源'}
              </span>
            )}
            {goalNote && (
              <span
                className="ui-chip"
                data-testid="storyboard-goal-duration"
                title="计划时长是分镜里各镜秒数之和，不代表实际成片；目标在创作引导的制作总览中设置"
              >
                {goalNote}
              </span>
            )}
          </>
        }
      >
        <div role="group" aria-label="分镜视图" className="flex gap-1">
          <button
            type="button"
            className={mode === 'edit' && layout === 'table' ? `${btn} bg-active` : btn}
            onClick={() => {
              setMode('edit')
              setLayout('table')
            }}
          >
            镜头表格
          </button>
          <button
            type="button"
            className={layout === 'cards' && mode === 'edit' ? `${btn} bg-active` : btn}
            onClick={() => {
              setMode('edit')
              setLayout('cards')
            }}
          >
            详细卡片
          </button>
        </div>
        {!(mode === 'edit' && layout === 'table') && (
          <button ref={addButton} type="button" className={btn} onClick={addShot}>
            <Icon name="plus" />
            添加镜头
          </button>
        )}
      </ModalHeader>
      {prepOpen && (
        <StoryboardPrepPanel
          prep={prep}
          folded={prepFolded}
          onToggleFold={(key) =>
            setPrepFolded((previous) => {
              const next = new Set(previous)
              if (next.has(key)) next.delete(key)
              else next.add(key)
              return next
            })
          }
          onLocate={locatePrep}
        />
      )}
      <ShotFlowHeader
        engine={engine}
        shots={shots}
        stage={flowStage}
        onStage={(next) => {
          setFlowStage(next)
          setMode('edit')
          setLayout('table')
        }}
      />
      {structureError && (
        <p role="alert" className="flex-none border-b border-line px-5 py-3 text-sm text-danger">
          {structureError}
        </p>
      )}
      <StoryboardToolbar
        scope={scope}
        hasShots={!!shots.length}
        hasExpanded={!!expanded.size}
        scopeDiffs={scopeDiffs}
        nextRole={nextBatchRole(expanded, targetIds)}
        hasCanvas={!!canvasId}
        onExpand={expand}
        onLink={() => {
          if (!writable()) return
          const result = linkExistingShots(engine.doc, id, targetIds)
          if (result.sequence === 'none') notify('画布上没有序列，请先创建序列')
          else if (result.sequence === 'ambiguous') notify('画布上有多个序列，请手动连接到目标序列')
          else
            notify(
              `已检查 ${result.linked} 个镜头并尝试关联${result.skipped ? `，${result.skipped} 个来源不完整或不唯一，已跳过` : ''}；已有声音设置保持不变，请在序列中检查配音和原声。`,
            )
        }}
        onBatch={batch}
        onSync={() => setSyncScope(targetIds)}
        onImpact={() => {
          onClose()
          useCanvas.getState().toggleImpact(true)
        }}
        onReview={() => setMode('review')}
        onSources={() => setMode('sources')}
        onAnimatic={() => {
          if (openAnimatic(engine, id, true)) onClose()
        }}
      />
      {mode === 'edit' && (
        <StoryboardPrepFilter
          scenes={sceneOptions}
          scene={sceneValue}
          missingOnly={missingOnly}
          shown={visibleShots.length}
          total={shots.length}
          onScene={setSceneFilter}
          onScenePrep={
            sceneValue.startsWith('asset:')
              ? () => useCanvas.getState().openScenePrep(sceneValue.slice(6))
              : undefined
          }
          onMissingOnly={setMissingOnly}
        />
      )}
      {mode === 'sources' ? (
        <SourceMappingPanel
          engine={engine}
          boardId={id}
          shots={shots}
          locateUnitId={sourceUnitTarget}
          onLocateUnitHandled={() => setSourceUnitTarget(null)}
          onLocateShot={(shotId) => {
            setMode('edit')
            setPicked(new Set([shotId]))
            setFocusTarget({ shotId })
          }}
          onLocateSource={(elementId) => {
            engine.selection.set([elementId])
            engine.zoomToFit([elementId])
            onClose()
          }}
        />
      ) : shots.length === 0 && !(mode === 'edit' && layout === 'table') ? (
        <EmptyState
          icon="frames"
          title="还没有镜头"
          hint="把剧本连到分镜节点后点“生成”，或手动添加镜头。"
        />
      ) : mode === 'review' ? (
        <StoryboardReview
          engine={engine}
          boardId={id}
          shots={shots}
          picked={picked}
          onPick={(sid, on) =>
            setPicked((previous) => {
              const next = new Set(previous)
              if (on) next.add(sid)
              else next.delete(sid)
              return next
            })
          }
        />
      ) : layout === 'table' ? (
        <ShotFlow
          engine={engine}
          boardId={id}
          shots={visibleShots}
          stage={flowStage}
          picked={visiblePicked}
          operationPicked={picked}
          onPick={(shotId, on) =>
            setPicked((previous) => {
              const next = new Set(previous)
              if (on) next.add(shotId)
              else next.delete(shotId)
              return next
            })
          }
          onPickAll={(on) => setPicked(new Set(on ? visibleShots.map((shot) => shot.id) : []))}
          onPatch={patch}
          onAdd={() => {
            setFlowStage(1)
            addShot()
          }}
          onRemove={(shotId) => void remove(shotId)}
          onPrompts={setPromptShot}
          onDetails={(shotId) => {
            setLayout('cards')
            setFocusTarget({ shotId })
          }}
          onLocate={(elementId) => {
            engine.selection.set([elementId])
            engine.zoomToFit([elementId])
            onClose()
          }}
          addRef={addButton}
          expanded={expanded.size > 0}
          onExpand={() => expand('new')}
          onBatch={() => batch('video')}
          onRowRef={(shotId, node) => {
            if (node) {
              shotElements.current.set(shotId, node)
              const shot = shots.find((item) => item.id === shotId)
              if (shot) syncShotPrepCount(node, shot.no, prepByShot.get(shotId)?.missingCount ?? 0)
            } else shotElements.current.delete(shotId)
          }}
          onNext={() => setFlowStage(flowStage === 3 ? 3 : ((flowStage + 1) as 2 | 3))}
        />
      ) : (
        <div
          className="ui-scrollbar min-h-0 overflow-auto bg-surface-2 p-4 sm:p-5"
          data-testid="storyboard-shots"
        >
          <div className="mb-4 flex items-center justify-between gap-3">
            <label className="flex w-fit items-center gap-2 text-xs text-ink-muted">
              <input
                type="checkbox"
                aria-label="全选"
                checked={visiblePicked.size > 0 && visiblePicked.size === visibleShots.length}
                onChange={(e) =>
                  setPicked(new Set(e.target.checked ? visibleShots.map((s) => s.id) : []))
                }
              />
              {visiblePicked.size
                ? `已选择 ${visiblePicked.size} / ${visibleShots.length} 个${filtering ? '可见' : ''}镜头`
                : filtering
                  ? '选择当前筛选镜头'
                  : '选择全部镜头'}
            </label>
            <button
              type="button"
              className="ui-btn ui-btn-secondary ui-btn-xs"
              onClick={() =>
                setCollapsed(new Set(allCollapsed ? [] : visibleShots.map((s) => s.id)))
              }
            >
              {allCollapsed ? '展开全部镜头' : '收起全部镜头'}
            </button>
          </div>
          <div className="space-y-2">
            {visibleShots.map((s) => (
              <article
                key={s.id}
                ref={(node) => {
                  if (node) shotElements.current.set(s.id, node)
                  else shotElements.current.delete(s.id)
                }}
                aria-label={`镜头 ${String(s.no).padStart(2, '0')}`}
                className="storyboard-shot rounded-xl border border-line bg-surface"
              >
                <div
                  className={`storyboard-shot-header flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 ${collapsed.has(s.id) ? '' : 'border-b border-line'}`}
                >
                  <button
                    type="button"
                    className="ui-btn ui-btn-secondary ui-btn-xs"
                    onClick={() => setStateShot(s.id)}
                  >
                    目的与起止状态
                  </button>
                  <input
                    type="checkbox"
                    aria-label={`选择镜头 ${s.no}`}
                    checked={picked.has(s.id)}
                    onChange={(e) => {
                      const next = new Set(picked)
                      if (e.target.checked) next.add(s.id)
                      else next.delete(s.id)
                      setPicked(next)
                    }}
                  />
                  <h3 className="mr-2 font-semibold tabular-nums">
                    <button
                      type="button"
                      className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-hover"
                      aria-label={`${collapsed.has(s.id) ? '展开' : '收起'}镜头 ${s.no}`}
                      aria-expanded={!collapsed.has(s.id)}
                      aria-controls={`shot-content-${s.id}`}
                      onClick={() =>
                        setCollapsed((previous) => {
                          const next = new Set(previous)
                          if (next.has(s.id)) next.delete(s.id)
                          else next.add(s.id)
                          return next
                        })
                      }
                    >
                      <Icon name={collapsed.has(s.id) ? 'chevronRight' : 'chevronDown'} size={14} />
                      镜头 {String(s.no).padStart(2, '0')}
                    </button>
                  </h3>
                  <ShotPrepCount shotNo={s.no} count={prepByShot.get(s.id)?.missingCount ?? 0} />
                  <DurationCell
                    value={s.duration}
                    onChange={(duration) => patch(s.id, { duration })}
                  />
                  <div className="flex shrink-0 items-center gap-2 whitespace-nowrap text-xs text-ink-muted">
                    景别
                    <Select
                      aria-label="景别"
                      className="w-28"
                      value={s.shotSize}
                      options={SHOT_SIZES.map((o) => ({ value: o }))}
                      onChange={(v) => patch(s.id, { shotSize: v as Shot['shotSize'] })}
                    />
                  </div>
                  <div className="storyboard-shot-actions ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {expanded.has(s.id) && <span className="ui-tag ui-tag-success">已展开</span>}
                    {s.edited && <span className="ui-tag ui-tag-accent">手改</span>}
                    {diffCount(s.id) > 0 && (
                      <button
                        type="button"
                        aria-label={`查看镜头 ${s.no} 的差异`}
                        className="ui-tag ui-tag-warning hover:brightness-110"
                        onClick={() => setSyncScope([s.id])}
                      >
                        {diffCount(s.id)} 处差异
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={`删除镜头 ${s.no}`}
                      title={expanded.has(s.id) ? '删除镜头（已展开的节点保留）' : '删除镜头'}
                      className="ui-btn ui-btn-xs ui-btn-quiet ui-icon-btn hover:text-danger"
                      onClick={() => void remove(s.id)}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>
                <div
                  id={`shot-content-${s.id}`}
                  hidden={collapsed.has(s.id)}
                  className={`storyboard-shot-content ${collapsed.has(s.id) ? 'hidden' : 'grid'} items-start gap-4 px-4 py-3`}
                >
                  <section aria-label="镜头内容" className="min-w-0 space-y-3">
                    <TextCell
                      value={s.description}
                      readValue={() => textValue(s.id, 'description')}
                      label="画面"
                      onChange={(v) => patch(s.id, { description: v })}
                    />
                    <div className="grid gap-3 sm:grid-cols-2">
                      <TextCell
                        value={s.lighting}
                        readValue={() => textValue(s.id, 'lighting')}
                        label="光影"
                        onChange={(lighting) => patch(s.id, { lighting })}
                      />
                      <TextCell
                        value={s.emotion}
                        readValue={() => textValue(s.id, 'emotion')}
                        label="情绪 / 语气"
                        onChange={(emotion) => patch(s.id, { emotion })}
                      />
                    </div>
                    <TextCell
                      value={s.characters.join('、')}
                      readValue={() => textValue(s.id, 'characters')}
                      label="出场"
                      onChange={(v) => patch(s.id, { characters: splitNames(v) })}
                    >
                      {s.characters.map((name) => (
                        <AssetBindingSelect
                          key={name}
                          engine={engine}
                          name={name}
                          binding={s.assetBindings?.[name]}
                          onChange={(binding) => {
                            patch(s.id, (current) => {
                              const assetBindings = { ...current.assetBindings }
                              if (binding) assetBindings[name] = binding
                              else delete assetBindings[name]
                              return { assetBindings }
                            })
                          }}
                        />
                      ))}
                    </TextCell>
                    <TextCell
                      value={s.sfx}
                      readValue={() => textValue(s.id, 'sfx')}
                      label="音效"
                      onChange={(sfx) => patch(s.id, { sfx })}
                    />
                  </section>
                  <section aria-label="生成提示词" className="min-w-0 space-y-3">
                    <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-subtle">
                      <span>生成提示词 · 可独立编辑</span>
                      <button
                        type="button"
                        className="ui-btn ui-btn-secondary ui-btn-xs"
                        aria-label={`镜头 ${s.no} 工作台`}
                        onClick={() =>
                          useCanvas.getState().openShotWorkbench({ boardId: id, shotId: s.id })
                        }
                      >
                        镜头工作台
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-quiet ui-btn-sm"
                        aria-label={`镜头 ${s.no} 控制`}
                        onClick={() => setControlShot(s.id)}
                      >
                        镜头控制
                      </button>
                    </div>
                    <TextCell
                      value={s.imagePrompt}
                      readValue={() => textValue(s.id, 'imagePrompt')}
                      label="分镜图提示词"
                      foldable
                      onChange={(v) => patch(s.id, { imagePrompt: v })}
                    />
                    <TextCell
                      value={s.motionPrompt}
                      readValue={() => textValue(s.id, 'motionPrompt')}
                      label="运动提示词"
                      foldable
                      onChange={(v) => patch(s.id, { motionPrompt: v })}
                    />
                    <div className="min-w-0">
                      <div className="mb-1 text-xs font-medium text-ink-muted">台词</div>
                      <DialogueCell
                        engine={engine}
                        shot={s}
                        readDialogue={() =>
                          readShots().find((shot) => shot.id === s.id)?.dialogue ?? []
                        }
                        onChange={(update) =>
                          patch(s.id, (current) => ({ dialogue: update(current.dialogue) }))
                        }
                      />
                    </div>
                  </section>
                </div>
              </article>
            ))}
            {!visibleShots.length && (
              <p className="py-8 text-center text-sm text-ink-subtle">没有符合条件的镜头</p>
            )}
          </div>
        </div>
      )}
      {promptShot && (
        <ShotPromptDialog
          engine={engine}
          boardId={id}
          shotId={promptShot}
          onClose={() => setPromptShot(null)}
          onPatch={(patchValue) => patch(promptShot, patchValue)}
        />
      )}
      {syncScope && (
        <StoryboardSync
          engine={engine}
          boardId={id}
          shotIds={syncScope}
          onClose={() => setSyncScope(null)}
        />
      )}
      {batchRequest && canvasId && (
        <BatchChecklist
          engine={engine}
          canvasId={canvasId}
          boardId={id}
          request={batchRequest}
          onClose={() => setBatchRequest(null)}
          onLocate={(row) => {
            setBatchRequest(null)
            if (row.nodeId) {
              engine.selection.set([row.nodeId])
              engine.zoomToFit([row.nodeId])
              onClose()
            }
          }}
          onStarted={(total) => {
            setBatchRequest(null)
            notify(`已按清单开始 ${total} 项生成；沿用、阻塞和跳过项保持原状`)
          }}
        />
      )}
      <AnimatePresence>
        {stateShot && canvasId && (
          <ShotStatePanel
            key={stateShot}
            engine={engine}
            canvasId={canvasId}
            boardId={id}
            shotId={stateShot}
            onClose={() => setStateShot(null)}
          />
        )}
        {controlShot && canvasId && (
          <ShotControls
            key={controlShot}
            engine={engine}
            canvasId={canvasId}
            boardId={id}
            shotId={controlShot}
            onClose={() => setControlShot(null)}
          />
        )}
      </AnimatePresence>
    </Modal>
  )
}
