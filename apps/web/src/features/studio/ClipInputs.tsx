import type { Engine } from '@plein/canvas-core'
import { REFERENCE_USES, type ReferenceUse, type VideoMode, VIDEO_MODE_LABELS } from '@plein/nodes'
import { useRef, useState } from 'react'
import { api, assetUrls } from '../../api/client'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { Segmented } from '../../ui/Segmented'
import { Select } from '../../ui/Select'
import { useLibrary } from '../library/store'
import { type MediaPick, useMediaLibrary } from '../media-library/store'
import {
  addClipReferences,
  type ClipInput,
  clipInputs,
  clipLimits,
  clipMode,
  type ClipMode,
  clipReferences,
  neighbor,
  removeClipInput,
  setClipMode,
  setClipUse,
  setEndFrame,
} from './clip'
import { shotSubjects, type StudioShot } from './model'

const MODES: Array<{ value: ClipMode; label: string; hint: string }> = [
  { value: 'image', label: '首帧', hint: '从本镜画面开始，后续动作由动态描述决定' },
  { value: 'frames', label: '首尾帧', hint: '从本镜画面过渡到尾帧画面，适合连续镜头和转场' },
  {
    value: 'reference',
    label: '全能参考',
    hint: '按用途参考图片、视频和音频重新构图。动态描述中可用 @图片1、@视频1 指定素材',
  },
]
const KINDS = [
  { kind: 'image', label: '图片', icon: 'image' },
  { kind: 'video', label: '视频', icon: 'video' },
  { kind: 'audio', label: '音频', icon: 'audio' },
] as const

/** 视频的画面依据：首帧、首尾帧或全能参考 */
export function ClipInputs({ engine, shot }: { engine: Engine; shot: StudioShot }) {
  const mode = clipMode(shot)
  const limits = clipLimits(shot)
  const allowed = (value: VideoMode) => !limits?.videoModes || limits.videoModes.includes(value)
  const known = MODES.find((item) => item.value === mode)
  const inputs = clipInputs(engine, shot)
  const readOnly = engine.doc.readOnly
  return (
    <section aria-label="生成方式">
      <h3 className="studio-label">生成方式</h3>
      <Segmented
        label="生成方式"
        layout="block"
        disabled={readOnly}
        value={mode as ClipMode}
        options={MODES.map((item) => ({ ...item, disabled: !allowed(item.value) }))}
        onChange={(value) => setClipMode(engine, shot, value)}
      />
      <p className="pt-2 text-xs text-ink-subtle">
        {!allowed(mode)
          ? '当前视频模型不支持这种方式，请更换生成方式或模型'
          : (known?.hint ?? `已在画布中设为「${VIDEO_MODE_LABELS[mode]}」`)}
      </p>
      {mode === 'frames' && <Frames engine={engine} shot={shot} end={inputs[0]} />}
      {mode === 'reference' && (
        <References engine={engine} shot={shot} inputs={clipReferences(engine, shot)} />
      )}
    </section>
  )
}

function useUpload(accept: string, multiple: boolean, onFiles: (files: File[]) => void) {
  const ref = useRef<HTMLInputElement>(null)
  return {
    open: (kind = accept) => {
      if (!ref.current) return
      ref.current.accept = kind
      ref.current.click()
    },
    input: (
      <input
        ref={ref}
        hidden
        type="file"
        accept={accept}
        multiple={multiple}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])]
          event.target.value = ''
          if (files.length) onFiles(files)
        }}
      />
    ),
  }
}

/** 上传期间切走画布时不再写入 */
async function uploaded(engine: Engine, files: readonly File[]) {
  try {
    const assets = await Promise.all(files.map((file) => api.upload(file)))
    return useCanvas.getState().engine === engine ? assets : []
  } catch (error) {
    useCanvas.getState().notify((error as Error).message)
    return []
  }
}

function Frames({ engine, shot, end }: { engine: Engine; shot: StudioShot; end?: ClipInput }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const readOnly = engine.doc.readOnly
  const next = neighbor(engine, shot, 1)
  const close = () => {
    setAnchor(null)
    setDraft(null)
  }
  const upload = useUpload('image/*', false, async (files) => {
    const [asset] = await uploaded(engine, files)
    if (asset) await setEndFrame(engine, shot, { asset })
  })
  const generate = () => {
    if (!draft?.trim()) return
    void setEndFrame(engine, shot, { prompt: draft })
    close()
  }
  return (
    <>
      <div className="studio-frames">
        <figure>
          <span className="studio-frame">
            {shot.imageId ? (
              <img alt="首帧" src={assetUrls.variant(shot.imageId, 'thumb-256')} />
            ) : (
              <Icon name="image" />
            )}
          </span>
          <figcaption>首帧 · 本镜画面</figcaption>
        </figure>
        <Icon name="chevronRight" size={14} />
        <figure>
          <button
            type="button"
            className="studio-frame"
            aria-label={end ? '更换尾帧' : '添加尾帧'}
            aria-expanded={!!anchor}
            disabled={readOnly}
            onClick={(event) => (anchor ? close() : setAnchor(event.currentTarget))}
          >
            {end?.assetId ? (
              <img alt="尾帧" src={assetUrls.variant(end.assetId, 'thumb-256')} />
            ) : end?.busy ? (
              <span className="ui-spinner size-4" />
            ) : (
              <Icon name={end ? 'image' : 'plus'} />
            )}
          </button>
          <figcaption>
            {end ? (end.label.endsWith('尾帧') ? '尾帧' : `尾帧 · ${end.label}`) : '添加尾帧'}
          </figcaption>
        </figure>
      </div>
      {end?.failure && !end.busy && (
        <p className="pt-1 text-xs text-danger">尾帧生成失败：{end.failure}</p>
      )}
      {end && !end.assetId && !end.busy && !end.failure && (
        <p className="pt-1 text-xs text-ink-muted">{end.label}尚未生成，生成后才能制作视频</p>
      )}
      {upload.input}
      <AnimatePresence>
        {anchor && (
          <Popover
            anchor={anchor}
            label="尾帧"
            placement="below"
            width={draft === null ? 240 : 320}
            scrollKey={draft === null ? 'menu' : 'draft'}
            onClose={close}
          >
            {draft === null ? (
              <>
                <Button
                  variant="menu"
                  disabled={!next}
                  onClick={() => {
                    close()
                    void setEndFrame(engine, shot, { next: true })
                  }}
                >
                  <Icon name="chevronRight" />
                  使用下一镜画面
                </Button>
                <Button variant="menu" disabled={!shot.imageId} onClick={() => setDraft('')}>
                  <Icon name="sparkle" />
                  生成尾帧
                </Button>
                <Button
                  variant="menu"
                  onClick={() => {
                    close()
                    pickMedia(`为镜头 ${shot.index} 选择尾帧`, 'image', false, ([asset]) => {
                      if (asset) void setEndFrame(engine, shot, { asset })
                    })
                  }}
                >
                  <Icon name="image" />
                  从素材选择
                </Button>
                <Button
                  variant="menu"
                  onClick={() => {
                    close()
                    upload.open()
                  }}
                >
                  <Icon name="upload" />
                  上传图片
                </Button>
                {end && (
                  <>
                    <div className="ui-sep" />
                    <Button
                      variant="menu"
                      onClick={() => {
                        close()
                        removeClipInput(engine, shot, end)
                      }}
                    >
                      <Icon name="x" />
                      移除尾帧
                    </Button>
                  </>
                )}
              </>
            ) : (
              <form
                className="flex flex-col gap-2 p-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  generate()
                }}
              >
                <textarea
                  // oxlint-disable-next-line jsx-a11y/no-autofocus -- 用户刚选择了填写尾帧内容
                  autoFocus
                  className="ui-input min-h-20 w-full"
                  aria-label="尾帧内容"
                  placeholder="镜头结束时的画面，例如：角色走到窗边，回头看向镜头"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation()
                    if (event.key === 'Escape') close()
                  }}
                />
                <Button type="submit" variant="primary" disabled={!draft.trim()}>
                  生成尾帧
                </Button>
              </form>
            )}
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}

const pickMedia = (
  title: string,
  kind: MediaPick['kind'],
  multiple: boolean,
  onPick: MediaPick['onPick'],
) =>
  useMediaLibrary.getState().show({
    projectId: useLibrary.getState().projectId ?? undefined,
    pick: { title, kind, multiple, onPick },
  })

function References({
  engine,
  shot,
  inputs,
}: {
  engine: Engine
  shot: StudioShot
  inputs: ClipInput[]
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const readOnly = engine.doc.readOnly
  const limits = clipLimits(shot)
  const most = {
    image: limits?.references?.max,
    video: limits?.referenceMedia?.video ?? 0,
    audio: limits?.referenceMedia?.audio ?? 0,
  }
  const count = (kind: ClipInput['kind']) => inputs.filter((input) => input.kind === kind).length
  const full = (kind: ClipInput['kind']) => most[kind] !== undefined && count(kind) >= most[kind]!
  const kinds = KINDS.filter(({ kind }) => most[kind] !== 0)
  const cast = shotSubjects(engine, shot.shot).filter(
    (item) => item.id && item.image && !inputs.some((input) => input.assetId === item.image),
  )
  const pictured = inputs.some((input) => input.elementId === shot.image?.id)
  const upload = useUpload(kinds.map(({ kind }) => `${kind}/*`).join(','), true, async (files) => {
    const assets = await uploaded(engine, files)
    if (assets.length) addClipReferences(engine, shot, { assets })
  })
  return (
    <div className="flex flex-col items-start gap-2 pt-2">
      {inputs.length > 0 && (
        <ul className="studio-refs">
          {inputs.map((input) => {
            const kind = KINDS.find((item) => item.kind === input.kind)!
            return (
              <li key={input.edgeId}>
                {input.assetId && input.kind !== 'audio' ? (
                  <img
                    alt=""
                    src={assetUrls.variant(
                      input.assetId,
                      input.kind === 'video' ? 'poster' : 'thumb-256',
                    )}
                  />
                ) : (
                  <span className="studio-cast-empty">
                    <Icon name={kind.icon} size={12} />
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate" title={input.label}>
                    {input.label}
                  </span>
                  <span className="block text-ink-subtle tabular-nums">
                    {kind.label}
                    {input.index}
                  </span>
                </span>
                <Select
                  className="ui-input ui-input-xs w-28"
                  aria-label={`${input.label}的用途`}
                  disabled={readOnly}
                  value={input.use ?? ''}
                  options={[
                    { value: '', label: '不指定用途' },
                    ...Object.entries(REFERENCE_USES[input.kind]).map(([value, label]) => ({
                      value,
                      label,
                    })),
                  ]}
                  onChange={(value) =>
                    setClipUse(
                      engine,
                      shot,
                      input,
                      (value || undefined) as ReferenceUse | undefined,
                    )
                  }
                />
                {!readOnly && (
                  <button
                    type="button"
                    className="studio-cast-remove"
                    aria-label={`移除${input.label}`}
                    onClick={() => removeClipInput(engine, shot, input)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {!readOnly && (
        <Button
          variant="quiet"
          size="sm"
          aria-expanded={!!anchor}
          onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
        >
          <Icon name="plus" size={14} />
          添加
        </Button>
      )}
      {upload.input}
      <AnimatePresence>
        {anchor && (
          <Popover
            anchor={anchor}
            label="添加参考素材"
            placement="below"
            width={260}
            onClose={() => setAnchor(null)}
          >
            {!pictured && !full('image') && (
              <Button
                variant="menu"
                onClick={() => {
                  setAnchor(null)
                  addClipReferences(engine, shot, { picture: true })
                }}
              >
                <Icon name="image" />
                本镜画面
              </Button>
            )}
            {cast.length > 0 && !full('image') && (
              <>
                <div className="ui-menu-label">出场主体</div>
                {cast.map((item) => (
                  <Button
                    key={item.id}
                    variant="menu"
                    onClick={() => {
                      setAnchor(null)
                      addClipReferences(engine, shot, { subjectId: item.id! })
                    }}
                  >
                    <img
                      alt=""
                      className="size-6 rounded-sm object-cover"
                      src={assetUrls.variant(item.image!, 'thumb-256')}
                    />
                    <span className="truncate">{item.label}</span>
                  </Button>
                ))}
              </>
            )}
            <div className="ui-menu-label">素材</div>
            {kinds.map(({ kind, label, icon }) => (
              <Button
                key={kind}
                variant="menu"
                disabled={full(kind)}
                onClick={() => {
                  setAnchor(null)
                  pickMedia(`为镜头 ${shot.index} 选择参考${label}`, kind, true, (assets) =>
                    addClipReferences(engine, shot, { assets }),
                  )
                }}
              >
                <Icon name={icon} />
                <span className="flex-1">选择{label}</span>
                {most[kind] !== undefined && (
                  <span className="text-xs text-ink-subtle tabular-nums">
                    {count(kind)} / {most[kind]}
                  </span>
                )}
              </Button>
            ))}
            <Button
              variant="menu"
              onClick={() => {
                setAnchor(null)
                upload.open()
              }}
            >
              <Icon name="upload" />
              上传文件
            </Button>
          </Popover>
        )}
      </AnimatePresence>
    </div>
  )
}
