import { designOf, presetImagesOf } from '@plein/nodes'
import type { Engine } from '@plein/canvas-core'
import { scriptDocument, setParams, type CanvasElement } from '@plein/doc'
import { useEffect, useRef, useState } from 'react'
import { findNode, placeElement } from '../../canvas/nodes'
import { adaptToModel, selectedModel } from '../../canvas/modelParams'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { confirmDialog } from '../../ui/Dialog'
import { Icon } from '../../ui/icons'
import { Input } from '../../ui/Input'
import { Segmented } from '../../ui/Segmented'
import { ModelPicker } from '../generator/ModelPicker'
import { useLibrary } from '../library/store'
import { ScriptToolbar } from '../script/ScriptToolbar'
import { connectedBoard } from '../script/storyboard'
import { useScriptWriter } from '../script/useScriptWriter'
import { applyBoardBundle, setLook, splitScript } from './actions'
import { StudioPresets, withGenerationSettings } from './StudioPresets'
import { cameraParts } from './Directing'
import { usePresets } from '../presets/catalog'
import { Field } from './Field'
import { StageSettings } from './GenerateSettings'
import {
  ideaOf,
  lastAspect,
  type Progress,
  rememberAspect,
  splitWishes,
  updateIdea,
  wishSplit,
} from './guide'
import { IdeaStart } from './IdeaStart'
import { applyFilmDesign, aspectOf, setMainAspect } from './film'
import { failureText, isBusy, scriptsOf, type StudioBoard } from './model'
import { lastFilm } from './known'
import { LookField } from './LookField'
import { LookNotice, useVideoModel } from './LookNotice'
import { FILM_SETTINGS, type FilmSettings } from './settings'
import { goStage } from './store'

export function StoryView({
  engine,
  boards,
  progress,
}: {
  engine: Engine
  boards: StudioBoard[]
  progress: Progress | null
}) {
  const scripts = scriptsOf(engine)
  const [picked, setPicked] = useState<string | null>(null)
  const current = scripts.find((script) => script.id === picked) ?? scripts[0]
  const create = () => {
    const rect = engine.camera.viewRect
    const last = lastFilm(useLibrary.getState().projectId)
    const base = scriptDocument()
    // 同一项目的下一集沿用上次的画幅、画风和生成设置
    const params = {
      ...base.params,
      ...(last.settings ? { [FILM_SETTINGS]: last.settings } : {}),
    }
    const id = placeElement(
      engine,
      { ...base, params },
      {
        x: rect.x + rect.w / 2,
        y: rect.y + rect.h / 2,
      },
    )
    const script = engine.doc.get(id)
    if (script && (last.look || last.aspectRatio))
      wishSplit(engine, script, {
        ...(last.look
          ? { visualStyle: last.look, styleImages: presetImagesOf(last.styleImages) }
          : {}),
        ...(last.aspectRatio ? { aspectRatio: last.aspectRatio } : {}),
      })
    engine.selection.clear()
    setPicked(id)
  }
  if (!current)
    return (
      <IdeaStart engine={engine} aspect={lastAspect()} onAspect={rememberAspect} onWrite={create} />
    )
  const drafting = progress?.step === 'write' && current === scripts[0]
  const idea = drafting ? ideaOf(engine) : undefined
  return (
    <div className="studio-story">
      <section className="studio-paper" aria-label="故事正文">
        <div className="studio-tabs" role="tablist" aria-label="剧本">
          {scripts.map((script) => (
            <button
              key={script.id}
              type="button"
              role="tab"
              aria-selected={script.id === current.id}
              className="studio-tab"
              onClick={() => setPicked(script.id)}
            >
              {scriptName(script)}
            </button>
          ))}
          {!engine.doc.readOnly && (
            <Button variant="quiet" size="sm" onClick={create}>
              <Icon name="plus" size={14} />
              新建剧本
            </Button>
          )}
        </div>
        {drafting && idea && (
          <Field
            className="studio-story-idea"
            label="创意"
            value={idea.text}
            rows={1}
            readOnly={engine.doc.readOnly || progress.busy}
            onCommit={(text) => updateIdea(engine, text)}
          />
        )}
        {drafting && progress.busy ? (
          <div className="studio-writer studio-drafting" role="status">
            <span className="ui-spinner size-5" />
            正在根据创意编写故事，完成后显示在这里，可以继续修改
          </div>
        ) : (
          <Writer key={current.id} engine={engine} id={current.id} />
        )}
      </section>
      <SplitPanel
        key={`split:${current.id}`}
        engine={engine}
        script={current}
        boards={boards}
        guided={
          current === scripts[0] && (progress?.step === 'write' || progress?.step === 'split')
        }
      />
    </div>
  )
}

const scriptName = (script: CanvasElement) => {
  const heading = /^#+\s*(.+)$/m.exec(script.text ?? '')?.[1]?.trim()
  return heading || script.name?.trim() || '未命名'
}

function Writer({ engine, id }: { engine: Engine; id: string }) {
  const isCurrent = useRef(
    () => useCanvas.getState().engine === engine && engine.doc.has(id),
  ).current
  const writer = useScriptWriter({ engine, id, isCurrent, onClose: () => {} }, true)
  if (!writer.editable)
    return (
      <div className="studio-writer studio-writer-text ui-scrollbar">
        {engine.doc.get(id)?.text}
      </div>
    )
  return (
    <>
      <div className="studio-writer-tools">
        <ScriptToolbar run={writer.run} insertFile={writer.insertFile} />
      </div>
      {writer.error && (
        <div role="alert" className="studio-writer-error">
          <p className="min-w-0 flex-1">{writer.error}</p>
          <Button variant="quiet" size="sm" onClick={() => writer.setError(null)}>
            关闭
          </Button>
        </div>
      )}
      <div ref={writer.attach} className="studio-writer" />
    </>
  )
}

function SplitPanel({
  engine,
  script,
  boards,
  guided,
}: {
  engine: Engine
  script: CanvasElement
  boards: StudioBoard[]
  /** 顶部的创作进度正在处理这份剧本，拆分按钮和失败原因都在那里 */
  guided: boolean
}) {
  const catalog = useCatalog((s) => s.catalog)
  const boardId = connectedBoard(engine.doc, script.id)
  const boardEl = boardId ? engine.doc.get(boardId) : undefined
  const board = boards.find((item) => item.id === boardId)
  const count = board?.shots.length ?? 0
  const info = findNode(catalog, 'plein/storyboard')
  const defaults = info?.defaults ?? {}
  const params: Record<string, unknown> = {
    ...defaults,
    ...(boardEl ? boardEl.params : splitWishes(script)),
  }
  const drawn = board?.shots.some((shot) => shot.image) ? aspectOf(board.shots) : undefined
  const aspect =
    params.aspectRatio === '9:16' || params.aspectRatio === '16:9'
      ? params.aspectRatio
      : (drawn ?? lastAspect())
  const settings = (script.params?.[FILM_SETTINGS] ?? {}) as FilmSettings
  const presets = usePresets()
  const creativeDefaults = designOf(params.creativeDefaults)
  const defaultDuration =
    typeof params.defaultDuration === 'number' ? params.defaultDuration : undefined
  const videoModel = useVideoModel(
    board?.shots.find((shot) => shot.video)?.video?.params?.model ?? settings.video?.model,
  )
  const [starting, setStarting] = useState(false)
  const running = isBusy(boardEl)
  const readOnly = engine.doc.readOnly
  const set = (patch: Record<string, unknown>) => {
    if (boardId) setParams(engine.doc, boardId, patch)
    else wishSplit(engine, script, patch)
  }
  // 拆完直接去看镜头，不让用户自己找结果在哪；previous 是提交前的运行，新运行成功才算数
  const waiting = useRef<{ previous?: string } | null>(null)
  const run = boardEl?.run
  useEffect(() => {
    if (!waiting.current || !run || run.id === waiting.current.previous) return
    if (run.status === 'failed') waiting.current = null
    if (run.status !== 'succeeded' || !count) return
    waiting.current = null
    if (useCanvas.getState().mode === 'story') goStage('image')
  }, [run, count])
  const split = async () => {
    if (
      count &&
      !(await confirmDialog({
        title: '重新拆分镜头',
        message: `将按当前剧本更新 ${count} 个镜头，手动修改过的镜头会保留。`,
        confirmLabel: '重新拆分',
      }))
    )
      return
    setStarting(true)
    waiting.current = { previous: run?.id }
    const started = await splitScript(engine, script.id, {
      aspectRatio: aspect,
      shotCount: Number(params.shotCount) || 8,
      prompt: String(params.prompt ?? ''),
      ...(Object.keys(creativeDefaults).length && { creativeDefaults }),
      ...(defaultDuration && { defaultDuration }),
      ...(params.visualStyle
        ? {
            visualStyle: String(params.visualStyle),
            styleImages: presetImagesOf(params.styleImages),
          }
        : {}),
      ...(params.model ? { model: String(params.model) } : {}),
    })
    if (!started) waiting.current = null
    setStarting(false)
  }
  const failure = failureText(boardEl)
  return (
    <aside className="studio-panel studio-split" aria-label="拆分镜头">
      <div className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
        <StudioPresets
          aspect={aspect}
          look={String(params.visualStyle ?? '')}
          images={presetImagesOf(params.styleImages)}
          design={creativeDefaults}
          duration={defaultDuration}
          settings={settings}
          existing={count}
          disabled={readOnly || running}
          onChange={(defaults, bundle) => {
            if (!bundle) return set({ ...defaults })
            const { doc } = engine
            if (doc.readOnly) return
            const style = bundle.design.style
            doc.undo.stopCapturing()
            doc.ydoc.transact(() => {
              set({
                ...defaults,
                ...(bundle.aspectRatio && { aspectRatio: bundle.aspectRatio }),
                ...(!boardId &&
                  style && { visualStyle: style.template, styleImages: style.images }),
              })
              setParams(doc, script.id, {
                [FILM_SETTINGS]: withGenerationSettings(settings, bundle),
              })
              if (boardId) {
                if (bundle.aspectRatio) setMainAspect(engine, [boardId], bundle.aspectRatio)
                applyBoardBundle(engine, boardId, bundle, cameraParts(presets))
                applyFilmDesign(engine, bundle.design)
              }
            }, doc.origin)
            doc.flush()
            doc.undo.stopCapturing()
          }}
        />
        <div>
          <span className="studio-label">画幅</span>
          <Segmented
            label="画幅"
            layout="block"
            value={aspect}
            disabled={readOnly}
            onChange={(value) => {
              rememberAspect(value)
              set({ aspectRatio: value })
              if (boardId) setMainAspect(engine, [boardId], value)
            }}
            options={[
              { value: '9:16', label: '竖屏 9:16' },
              { value: '16:9', label: '横屏 16:9' },
            ]}
          />
          {drawn && aspect !== drawn && (
            <p className="pt-2 text-xs text-ink-subtle">
              已生成的画面不受影响，如需更换，请在「画面」页重新生成。
            </p>
          )}
        </div>
        <div>
          <LookField
            value={String(params.visualStyle ?? '')}
            readOnly={readOnly}
            images={presetImagesOf(params.styleImages)}
            onChange={(visualStyle, styleImages) =>
              boardId
                ? setLook(engine, boardId, visualStyle, styleImages)
                : set({ visualStyle, styleImages })
            }
          />
          <div className="pt-2 empty:hidden">
            <LookNotice look={String(params.visualStyle ?? '')} videoModel={videoModel} />
          </div>
          {drawn && (
            <p className="pt-2 text-xs text-ink-subtle">
              {params.styleApart
                ? '更换画风后，重新生成的主体图和画面使用新画风，已生成的不变。'
                : '更换画风后需重新拆分镜头才会生效。'}
            </p>
          )}
        </div>
        <Field
          label="节奏和要求"
          value={String(params.prompt ?? '')}
          rows={3}
          readOnly={readOnly}
          placeholder="例如：竖屏短剧，每镜 3–5 秒，开头设置悬念"
          onCommit={(prompt) => set({ prompt })}
        />
        <label className="flex items-center justify-between gap-3">
          <span className="text-sm">镜头数量（约）</span>
          <Input
            className="w-20 text-right tabular-nums"
            inputMode="numeric"
            readOnly={readOnly}
            defaultValue={String(params.shotCount ?? 8)}
            onKeyDown={(event) => event.stopPropagation()}
            onBlur={(event) => {
              const value = Math.min(30, Math.max(1, Math.round(Number(event.target.value) || 8)))
              event.target.value = String(value)
              if (value !== params.shotCount) set({ shotCount: value })
            }}
          />
        </label>
        {!count &&
          !readOnly &&
          (['image', 'video'] as const).map((stage) => (
            <div key={stage}>
              <span className="studio-label">{stage === 'image' ? '画面生成' : '视频生成'}</span>
              <StageSettings
                stage={stage}
                value={settings[stage] ?? {}}
                ratio={aspect}
                fixedRatio
                onChange={(_what, patch) =>
                  setParams(engine.doc, script.id, {
                    [FILM_SETTINGS]: { ...settings, [stage]: { ...settings[stage], ...patch } },
                  })
                }
              />
            </div>
          ))}
        {info && !readOnly && (
          <div>
            <span className="studio-label">拆分模型</span>
            <ModelPicker
              value={String(params.model ?? '')}
              node={info}
              catalog={catalog}
              onChange={(model) => {
                const next = { ...params, model }
                const { patch } = adaptToModel(
                  info,
                  next,
                  selectedModel(catalog, info, next)?.info,
                  0,
                )
                set({ model, ...patch })
              }}
            />
          </div>
        )}
        {running && (
          <p className="text-xs text-ink-subtle" role="note">
            正在拆分，此时的修改在下次拆分时生效。
          </p>
        )}
        {failure && !guided && <p className="text-xs text-danger">拆分失败：{failure}</p>}
      </div>
      {!readOnly && !guided && (
        <footer className="border-t border-line p-3">
          <Button
            variant="secondary"
            size="lg"
            className="w-full"
            busy={starting || running}
            disabled={!script.text?.trim()}
            onClick={() => void split()}
          >
            {running ? '正在拆分镜头…' : count ? '按当前剧本重新拆分' : '拆分镜头'}
          </Button>
        </footer>
      )}
    </aside>
  )
}
