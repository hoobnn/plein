import {
  attachSubjectImage,
  detachReference,
  setPrimaryReference,
  subjectImageNode,
} from '@plein/capabilities'
import { type Engine, isEditableTarget } from '@plein/canvas-core'
import { type CanvasElement, setParams } from '@plein/doc'
import { voiceOf } from '@plein/nodes'
import type { Asset } from '@plein/protocol'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, assetUrls } from '../../api/client'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { confirmDialog, promptDialog } from '../../ui/Dialog'
import { EmptyState } from '../../ui/EmptyState'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { Segmented } from '../../ui/Segmented'
import { VoicePicker } from '../../ui/VoicePicker'
import { coverOf, saveCardToLibrary } from '../library/canvas'
import { useLibrary } from '../library/store'
import { ProfileSummary } from '../generator/ProfileSummary'
import { useMediaLibrary } from '../media-library/store'
import {
  addSavedSubject,
  applySavedSubject,
  createSubject,
  drawSubjects,
  generateSubjectImage,
  recastShots,
  reuseSaved,
  removeSubjects,
  setSubjectKind,
  updateSubject,
} from './actions'
import { Field } from './Field'
import { overlayOpen } from './keys'
import { ownMatch, savedMatches } from './known'
import {
  type CastSubjectKind,
  failureText,
  firstMention,
  needsLook,
  type StudioSubject,
  SUBJECT_KINDS,
  type SubjectKind,
  subjectReferences,
} from './model'
import { SavedSubjects, useSavedItems } from './SavedSubjects'
import { useStudio } from './store'

const kindInfo = (kind: SubjectKind) => SUBJECT_KINDS.find((item) => item.kind === kind)!

export function SubjectsView({ engine, subjects }: { engine: Engine; subjects: StudioSubject[] }) {
  const selected = useStudio((s) => s.subject)
  const select = useStudio((s) => s.selectSubject)
  const [busy, setBusy] = useState(false)
  const [picker, setPicker] = useState<HTMLElement | null>(null)
  const readOnly = engine.doc.readOnly
  const current = subjects.find((subject) => subject.key === selected)
  // 道具和只出现一次的场景不催着出图，需要时在各自的面板里生成
  const drawable = subjects.filter(
    (subject) =>
      !subject.images.length &&
      !subject.running &&
      subject.kind !== 'style' &&
      (needsLook(subject) || (!!subject.id && !subject.shots)),
  )
  const add = async (kind: CastSubjectKind) => {
    const name = await promptDialog({
      title: `新建${kindInfo(kind).label}`,
      placeholder: '名称',
      confirmLabel: '新建',
      maxLength: 40,
    })
    if (!name?.trim()) return
    const id = await createSubject(engine, { name: name.trim(), kind })
    if (id) select(id)
  }
  const drawAll = async () => {
    setBusy(true)
    // 本项目存过的直接沿用，只为其余的付费生成
    const left = await reuseSaved(engine, drawable)
    if (
      left.length &&
      (await confirmDialog({
        title: `生成 ${left.length} 张主体图`,
        message: `将为 ${left.map((item) => item.name).join('、')} 各生成一张参考图，共调用模型 ${left.length} 次。`,
        confirmLabel: '开始生成',
      }))
    )
      await drawSubjects(engine, left)
    setBusy(false)
  }
  const { items, projectId } = useSavedItems()
  /** 还没有图、资产库里又有同名的：提示沿用，不用重新生成 */
  const reusable = readOnly
    ? []
    : subjects.flatMap((subject) => {
        if (subject.images.length || subject.running) return []
        const found = savedMatches(items, projectId, subject).filter((item) => coverOf(item))
        const item = ownMatch(found, projectId, subject) ?? (found.length === 1 ? found[0] : null)
        return item ? [{ subject, item }] : []
      })
  const reuseAll = async () => {
    setBusy(true)
    for (const { subject, item } of reusable) {
      const id = await applySavedSubject(engine, subject, item)
      if (id) await recastShots(engine, subject, id)
    }
    setBusy(false)
  }
  /** 有图但还没存进资产库的 */
  const unsaved = subjects.filter(
    (subject) =>
      subject.id &&
      subject.images.length > 0 &&
      !items.some((item) => item.id === engine.doc.get(subject.id!)?.params?.libraryId),
  )
  const saveAll = async () => {
    setBusy(true)
    let saved = 0
    for (const subject of unsaved)
      if (await saveSubject(engine, engine.doc.get(subject.id!)!, false)) saved++
    setBusy(false)
    if (saved) useCanvas.getState().notify(`已将 ${saved} 个主体保存到资产库，可在其他画布中使用`)
  }
  /** 拖入图片：每张按文件名建一个主体，已有同名的就加到它名下 */
  const dropFiles = async (kind: CastSubjectKind, files: File[]) => {
    const images = files.filter((file) => file.type.startsWith('image/'))
    if (!images.length) return
    setBusy(true)
    try {
      for (const file of images) {
        const name =
          file.name
            .replace(/\.[^.]+$/, '')
            .trim()
            .slice(0, 40) || kindInfo(kind).label
        const same = subjects.find((item) => item.kind === kind && item.name === name)
        const id =
          same?.id ?? (await createSubject(engine, { name, kind, description: same?.description }))
        if (id) await addImages(engine, id, [file])
      }
    } catch (error) {
      useCanvas.getState().notify((error as Error).message)
    }
    setBusy(false)
  }
  return (
    <div className="studio-subjects">
      <div className="ui-scrollbar min-w-0 flex-1 overflow-y-auto px-6 pb-8">
        <header className="studio-page-head">
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-medium">主体</h1>
            <p className="text-sm text-ink-subtle">
              重复出现的角色、场景和道具。参考图用于保持各镜头形象一致。
            </p>
          </div>
          {!readOnly && (
            <Button
              variant="secondary"
              aria-expanded={!!picker}
              onClick={(event) => setPicker(picker ? null : event.currentTarget)}
            >
              <Icon name="library" size={16} />
              从资产库添加
            </Button>
          )}
          {!readOnly && unsaved.length > 1 && (
            <Button
              variant="secondary"
              disabled={busy}
              title="保存后可在续集和其他项目中使用"
              onClick={() => void saveAll()}
            >
              全部保存到资产库
            </Button>
          )}
          <AnimatePresence>
            {picker && (
              <Popover
                anchor={picker}
                placement="below"
                onClose={() => setPicker(null)}
                label="资产库"
                width={380}
              >
                <SavedSubjects
                  engine={engine}
                  onPick={async (item) => {
                    const missing = subjects.find(
                      (one) =>
                        one.kind === item.kind && one.name === item.name && !one.images.length,
                    )
                    const id = missing
                      ? await applySavedSubject(engine, missing, item)
                      : await addSavedSubject(engine, item)
                    if (id) select(id)
                  }}
                />
              </Popover>
            )}
          </AnimatePresence>
          {drawable.length > 0 && !readOnly && (
            <Button variant="secondary" busy={busy} onClick={() => void drawAll()}>
              <Icon name="sparkle" size={16} />
              生成缺少的 {drawable.length} 张图
            </Button>
          )}
        </header>
        {reusable.length > 0 && (
          <div className="studio-hint" role="note">
            <p className="min-w-0 flex-1">
              资产库中已有{reusable.map(({ subject }) => `「${subject.name}」`).join('')}
              ，可以沿用保存的形象。
            </p>
            <Button variant="secondary" size="sm" busy={busy} onClick={() => void reuseAll()}>
              {reusable.length > 1 ? '全部使用' : '使用'}
            </Button>
          </div>
        )}
        {SUBJECT_KINDS.map((info) => {
          const list = subjects.filter((subject) => subject.kind === info.kind)
          if (info.kind === 'style' && !list.length) return null
          return (
            <section
              key={info.kind}
              aria-label={info.label}
              className="studio-drop mb-8"
              data-file-drop={!readOnly && info.kind !== 'style' ? '' : undefined}
              onDrop={(event) => {
                if (readOnly || info.kind === 'style') return
                void dropFiles(info.kind, [...event.dataTransfer.files])
              }}
            >
              <h2 className="studio-section-title">
                {info.label}
                <span className="text-ink-subtle tabular-nums">{list.length || ''}</span>
              </h2>
              <div className="studio-grid">
                {list.map((subject) => (
                  <button
                    key={subject.key}
                    type="button"
                    className="studio-subject"
                    aria-pressed={subject.key === current?.key}
                    onClick={() => select(subject.key === current?.key ? null : subject.key)}
                  >
                    <span className="studio-cover">
                      {subject.images[0] ? (
                        <img
                          loading="lazy"
                          alt=""
                          src={assetUrls.variant(subject.images[0], 'thumb-1024')}
                        />
                      ) : subject.running ? (
                        <span className="ui-spinner size-5" />
                      ) : (
                        <span className="flex flex-col items-center gap-2 text-xs text-ink-subtle">
                          <Icon name={info.icon} size={24} />
                          暂无图片
                        </span>
                      )}
                      {subject.running && !!subject.images[0] && (
                        <span className="studio-cover-busy">
                          <span className="ui-spinner size-4" />
                        </span>
                      )}
                    </span>
                    <span className="flex items-baseline gap-2 px-1 pt-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {subject.name}
                      </span>
                      {subject.shots > 0 && (
                        <span className="text-xs text-ink-subtle tabular-nums">
                          {subject.shots} 个镜头
                        </span>
                      )}
                    </span>
                  </button>
                ))}
                {!readOnly && info.kind !== 'style' && (
                  <button
                    type="button"
                    className="studio-subject studio-subject-add"
                    onClick={() => void add(info.kind)}
                  >
                    <span className="studio-cover">
                      <Icon name="plus" size={20} />
                    </span>
                    <span className="block px-1 pt-2 text-left text-sm text-ink-muted">
                      新建{info.label}，或拖入图片
                    </span>
                  </button>
                )}
              </div>
            </section>
          )
        })}
      </div>
      {current && (
        <SubjectPanel
          key={current.key}
          engine={engine}
          subject={current}
          onClose={() => select(null)}
        />
      )}
    </div>
  )
}

function SubjectPanel({
  engine,
  subject,
  onClose,
}: {
  engine: Engine
  subject: StudioSubject
  onClose(): void
}) {
  const file = useRef<HTMLInputElement>(null)
  const [adding, setAdding] = useState<HTMLElement | null>(null)
  const [browsing, setBrowsing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [kind, setKind] = useState<CastSubjectKind>(
    subject.kind === 'style' ? 'character' : subject.kind,
  )
  const recasting = useStudio((s) => s.recasting)
  const [draft, setDraft] = useState(() =>
    subject.id
      ? ''
      : subject.description ||
        (subject.kind === 'character' ? firstMention(engine, subject.name) : ''),
  )
  const readOnly = engine.doc.readOnly
  const card = subject.id ? engine.doc.get(subject.id) : undefined
  const references = card ? subjectReferences(engine, card) : []
  const node = card && subjectImageNode(engine.doc, card.id)
  const failure = failureText(node)
  /** 第一次操作时才真正建好设定，用户不用先「创建」再「生成」 */
  const ensure = async () => {
    if (subject.id) return subject.id
    const id = await createSubject(engine, { name: subject.name, kind, description: draft })
    if (id) useStudio.getState().selectSubject(id)
    return id
  }
  const act = async (run: (id: string) => Promise<unknown>) => {
    setBusy(true)
    try {
      const id = await ensure()
      if (id) await run(id)
    } catch (error) {
      useCanvas.getState().notify((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const upload = (files: File[]) => {
    const images = files.filter((item) => item.type.startsWith('image/'))
    if (images.length && !readOnly) void act((id) => addImages(engine, id, images))
  }
  const paste = useRef(upload)
  paste.current = upload
  useEffect(() => {
    const on = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target) || overlayOpen()) return
      const files = [...(event.clipboardData?.files ?? [])]
      if (!files.length) return
      event.preventDefault()
      paste.current(files)
    }
    window.addEventListener('paste', on)
    return () => window.removeEventListener('paste', on)
  }, [])
  const closeMenu = () => {
    setAdding(null)
    setBrowsing(false)
  }
  return (
    <aside
      className="studio-panel studio-subject-panel studio-drop"
      aria-label={`${subject.name}的设定`}
      data-file-drop={!readOnly && subject.kind !== 'style' ? '' : undefined}
      onDrop={(event) => upload([...event.dataTransfer.files])}
    >
      <header className="studio-panel-head">
        <h2 className="min-w-0 flex-1 truncate text-base font-medium">{subject.name}</h2>
        <Button variant="quiet" size="sm" iconOnly aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </Button>
      </header>
      <div className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
        <div className="studio-portrait">
          {subject.images[0] ? (
            <button
              type="button"
              className="contents"
              aria-label="放大查看"
              onClick={() =>
                useCanvas
                  .getState()
                  .view({ assetId: subject.images[0]!, kind: 'image', name: subject.name })
              }
            >
              <img alt={subject.name} src={assetUrls.variant(subject.images[0], 'thumb-1024')} />
            </button>
          ) : subject.running ? (
            <span className="ui-spinner size-5" />
          ) : (
            <EmptyState compact icon="image" title="暂无图片" />
          )}
        </div>
        {references.length > 1 && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="全部图片">
            {references.map((ref, i) => (
              <span key={ref.sourceId} className="studio-ref">
                <button
                  type="button"
                  className="studio-take"
                  aria-pressed={i === 0}
                  title={i === 0 ? '当前主图' : '设为主图'}
                  onClick={() => {
                    if (i && !readOnly) setPrimaryReference(engine.doc, subject.id!, ref.sourceId)
                  }}
                >
                  <img alt="" src={assetUrls.variant(ref.assetId, 'thumb-256')} />
                </button>
                {!readOnly && (
                  <button
                    type="button"
                    className="studio-cast-remove"
                    aria-label="移除图片"
                    onClick={() => detachReference(engine.doc, subject.id!, ref.sourceId)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        {failure && <p className="text-xs text-danger">生成失败：{failure}</p>}
        {!readOnly && subject.kind !== 'style' && (
          <div className="flex gap-2">
            <Button
              variant="primary"
              className="flex-1"
              busy={busy || subject.running}
              onClick={() => void act((id) => generateSubjectImage(engine, id))}
            >
              <Icon name="sparkle" size={16} />
              {node?.results?.length ? '重新生成' : '生成'}
            </Button>
            <Button
              variant="secondary"
              className="flex-1"
              disabled={busy}
              aria-expanded={!!adding}
              onClick={(event) => (adding ? closeMenu() : setAdding(event.currentTarget))}
            >
              <Icon name="plus" size={16} />
              添加图片
            </Button>
            <AnimatePresence>
              {adding && (
                <Popover
                  anchor={adding}
                  placement="below"
                  label="添加图片"
                  width={browsing ? 380 : 240}
                  scrollKey={browsing ? 'library' : 'menu'}
                  onClose={closeMenu}
                >
                  {browsing ? (
                    <SavedSubjects
                      engine={engine}
                      kind={subject.kind}
                      first={subject.name}
                      onPick={async (item) => {
                        const id = await applySavedSubject(engine, subject, item)
                        if (id) useStudio.getState().selectSubject(id)
                        if (id) void recastShots(engine, subject, id)
                      }}
                    />
                  ) : (
                    <>
                      <Button
                        variant="menu"
                        onClick={() => {
                          closeMenu()
                          file.current?.click()
                        }}
                      >
                        <Icon name="upload" />
                        上传图片
                      </Button>
                      <Button
                        variant="menu"
                        onClick={() => {
                          closeMenu()
                          useMediaLibrary.getState().show({
                            projectId: useLibrary.getState().projectId ?? undefined,
                            pick: {
                              title: `为「${subject.name}」选择图片`,
                              kind: 'image',
                              multiple: true,
                              onPick: (assets) =>
                                void act(async (id) => attachImages(engine, id, assets)),
                            },
                          })
                        }}
                      >
                        <Icon name="image" />
                        从素材选择
                      </Button>
                      <Button variant="menu" onClick={() => setBrowsing(true)}>
                        <Icon name="library" />
                        使用资产库中的{kindInfo(subject.kind).label}
                      </Button>
                    </>
                  )}
                </Popover>
              )}
            </AnimatePresence>
            <input
              ref={file}
              hidden
              type="file"
              accept="image/*"
              multiple
              onChange={(event) => {
                const picked = [...(event.target.files ?? [])]
                event.target.value = ''
                upload(picked)
              }}
            />
          </div>
        )}
        {subject.kind !== 'style' && !readOnly && (
          <div>
            <span className="studio-label">类型</span>
            <Segmented
              label="主体类型"
              layout="block"
              value={kind}
              onChange={(next) => {
                setKind(next)
                if (card) setSubjectKind(engine, card.id, next)
              }}
              options={SUBJECT_KINDS.flatMap((item) =>
                item.kind === 'style' ? [] : [{ value: item.kind, label: item.label }],
              )}
            />
          </div>
        )}
        {card && (
          <Field
            label="名称"
            value={card.name ?? ''}
            rows={1}
            readOnly={readOnly}
            onCommit={(name) => {
              if (name.trim()) updateSubject(engine, card.id, { name: name.trim() })
            }}
          />
        )}
        <Field
          label="外观描述"
          value={card ? subject.description : draft}
          rows={6}
          readOnly={readOnly}
          placeholder={
            subject.kind === 'character' ? '年龄、发型、穿着、神态' : '空间、材质、光线、显著特征'
          }
          onCommit={(description) => {
            if (card) updateSubject(engine, card.id, { description })
            else setDraft(description)
          }}
        />
        {card && recasting === card.id && (
          <p role="status" className="flex items-center gap-2 text-xs text-ink-muted">
            <span className="ui-spinner size-4" />
            正在按新形象更新镜头描述，约需 1–2 分钟
          </p>
        )}
        {card && subject.kind === 'character' && !readOnly && (
          <div>
            <span className="studio-label">配音音色</span>
            <VoicePicker
              value={voiceOf(card.params)}
              onChange={(voice) => {
                engine.doc.undo.stopCapturing()
                setParams(engine.doc, card.id, { voice })
                engine.doc.flush()
                engine.doc.undo.stopCapturing()
              }}
            />
          </div>
        )}
        {card && !readOnly && subject.images.length > 0 && (
          <KeepSubject engine={engine} card={card} />
        )}
        {!readOnly && (
          <Button
            variant="quiet"
            size="sm"
            className="self-start"
            onClick={() => {
              onClose()
              removeSubjects(engine, [subject])
            }}
          >
            <Icon name="trash" size={14} />
            {subject.shots ? `删除，并从 ${subject.shots} 个镜头中移除` : '删除'}
          </Button>
        )}
        {card && subject.kind === 'character' && (
          <details className="studio-more">
            <summary>时期、服装与表情</summary>
            <ProfileSummary engine={engine} el={card} />
          </details>
        )}
      </div>
    </aside>
  )
}

/** 一次加几张图，第一张作为主图 */
function attachImages(engine: Engine, id: string, assets: readonly Asset[]) {
  engine.doc.undo.stopCapturing()
  const name = `${engine.doc.get(id)?.name ?? '主体'} · 参考图`
  for (const asset of [...assets].reverse()) attachSubjectImage(engine.doc, id, { ...asset, name })
  engine.doc.undo.stopCapturing()
}

async function addImages(engine: Engine, id: string, files: readonly File[]) {
  const assets = await Promise.all(files.map((item) => api.upload(item)))
  if (useCanvas.getState().engine === engine) attachImages(engine, id, assets)
}

async function saveSubject(engine: Engine, card: CanvasElement, announce = true) {
  const { canvasId } = useCanvas.getState()
  if (!canvasId) return false
  try {
    const library = useLibrary.getState()
    await library.load()
    await saveCardToLibrary(engine, card, library.projectId, useLibrary.getState(), {
      canvasId,
      current: () => useCanvas.getState().engine === engine,
    })
    if (announce)
      useCanvas.getState().notify(`已将「${card.name ?? '主体'}」保存到资产库，可在其他画布中使用`)
    return true
  } catch (error) {
    useCanvas.getState().notify((error as Error).message)
    return false
  }
}

/** 存下来给下一集、别的项目用；改过之后再存一次就更新。 */
function KeepSubject({ engine, card }: { engine: Engine; card: CanvasElement }) {
  const items = useLibrary((s) => s.items)
  const [busy, setBusy] = useState(false)
  const item = items.find((one) => one.id === card.params?.libraryId)
  const images = subjectReferences(engine, card).map((ref) => ref.assetId)
  const updates = useQuery({
    queryKey: [
      'subject-library',
      card.id,
      item?.id,
      item?.updatedAt,
      JSON.stringify([card.name, card.params, images]),
    ],
    enabled: !!item,
    queryFn: () => api.libraryUpdates(item!.id),
  })
  const mine = updates.data?.cards.find((one) => one.nodeId === card.id)
  const differs = !!mine && !mine.pinned && mine.changes.length > 0
  const keep = async () => {
    setBusy(true)
    await saveSubject(engine, card)
    setBusy(false)
    void updates.refetch()
  }
  const pull = async () => {
    if (!item || !mine || !updates.data) return
    setBusy(true)
    try {
      await api.applyLibraryUpdates(item.id, {
        revision: updates.data.revision,
        targets: [
          {
            canvasId: mine.canvasId,
            nodeId: mine.nodeId,
            expected: mine.expected,
            mode: 'update',
            fields: mine.changes.map((change) => change.field),
          },
        ],
      })
      useCanvas.getState().notify(`「${item.name}」已更新为资产库中的版本，已生成的画面不变`)
      const before = {
        name: card.name?.trim() ?? item.name,
        description: String(card.params?.description ?? ''),
      }
      void recastShots(engine, before, card.id, item.description)
    } catch (error) {
      useCanvas.getState().notify((error as Error).message)
    }
    setBusy(false)
    void updates.refetch()
  }
  if (item && !differs)
    return (
      <p className="flex items-center gap-2 text-xs text-ink-subtle">
        <Icon name="check" size={14} />
        已保存到资产库
      </p>
    )
  return (
    <div>
      {differs && <p className="pb-2 text-xs text-ink-muted">与资产库中保存的版本不同</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" busy={busy} onClick={() => void keep()}>
          <Icon name="library" size={14} />
          {item ? '更新资产库' : '保存到资产库'}
        </Button>
        {differs && (
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void pull()}>
            使用资产库版本
          </Button>
        )}
      </div>
    </div>
  )
}
