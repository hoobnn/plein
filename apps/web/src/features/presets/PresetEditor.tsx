import {
  ASPECTS,
  builtinPreset,
  type CreativePreset,
  GENERATION_COUNTS,
  PresetContent,
  PRESET_IMAGE_LIMIT,
} from '@plein/nodes'
import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../api/client'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { confirmDialog } from '../../ui/Dialog'
import { Icon } from '../../ui/icons'
import { Input } from '../../ui/Input'
import { Modal, ModalHeader } from '../../ui/Modal'
import { Select } from '../../ui/Select'
import { LookSwatch } from '../studio/LookSwatch'
import { PALETTE_TONES, PalettePreview } from '../studio/Previews'
import { GROUPS, LABELS } from './catalog'
import { type DraftImage, PresetImageField } from './PresetImageField'
import { ParameterFields } from './ParameterFields'

const writingHints: Partial<Record<PresetContent['kind'], string>> = {
  speech: '只写气息、重音和停顿。台词和音色在作品中设置。',
  negative: '用逗号分隔要排除的内容，例如 多余手指，关节扭曲。',
  action: '视频使用这一行。写清一个动作的起势、方向和结束状态。',
  pacing: '拆分镜头时使用这段节奏要求，剪辑时采用下面的倍速和对白间隔。',
  transition: '说明适用的剪切点。成片使用下方设置的方式和时长。',
  bundle: '说明适合的题材或用途。说明文字不会加入生成提示词。',
  'camera.move': '用一行写清镜头路径。生成器可以另选速度，建议从动作开始写。',
  emotion: '情绪描述也会用作配音语气指令。选用配音风格后，语气以配音风格为准。',
}

export interface EditPreset {
  initial: PresetContent
  original?: CreativePreset
}

export function PresetEditor({
  edit,
  close,
  saved,
}: {
  edit: EditPreset
  close(): void
  saved(id: string): void
}) {
  const { initial, original } = edit
  const [draft, setDraft] = useState(initial)
  const [images, setImages] = useState<DraftImage[]>(initial.images ?? [])
  const fileKey = useRef(0)
  const upload = useRef<AbortController | null>(null)
  useEffect(() => () => upload.current?.abort(), [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const name = useRef<HTMLInputElement>(null)
  const { kind, params } = draft
  const isRecipe = GROUPS.创作配方.some((key) => key === kind)
  const visualRecipe = kind === 'image' || kind === 'video'
  const note = kind === 'bundle' || kind === 'transition'
  const tones =
    kind === 'style' ? ['天空', '山丘', '地面'] : kind === 'palette' ? PALETTE_TONES : null
  const update = (patch: Partial<PresetContent>) => {
    setError('')
    setDraft({ ...draft, ...patch })
  }
  const addImages = (files: File[]) => {
    if (busy || !files.length) return
    if (files.some((file) => !/^image\/(jpeg|png|webp)$/i.test(file.type)))
      return setError('请选择 JPG、PNG 或 WebP 图片')
    if (files.length + images.length > PRESET_IMAGE_LIMIT)
      return setError('每个预设最多添加 ' + PRESET_IMAGE_LIMIT + ' 张参考图')
    setError('')
    setImages([...images, ...files.map((file) => ({ key: 'file-' + ++fileKey.current, file }))])
  }
  const dirty =
    JSON.stringify(initial) !== JSON.stringify(draft) ||
    images.length !== (initial.images?.length ?? 0) ||
    images.some((image, i) => image !== initial.images?.[i])
  const cancel = async () => {
    if (busy) return
    if (
      !dirty ||
      (await confirmDialog({
        title: '放弃这次编辑？',
        message: '尚未保存的预设内容会丢失。',
        confirmLabel: '放弃编辑',
        cancelLabel: '继续编辑',
        danger: true,
      }))
    )
      close()
  }
  const save = async (asCopy = false) => {
    const parsed = PresetContent.safeParse(draft)
    if (!parsed.success) {
      setError(parsed.error.issues[0]!.message)
      return
    }
    const controller = new AbortController()
    upload.current = controller
    setBusy(true)
    setError('')
    try {
      const ids: string[] = []
      for (const image of images) {
        const id =
          typeof image === 'string'
            ? image
            : (await api.uploadPresetImage(image.file, controller.signal)).id
        controller.signal.throwIfAborted()
        if (ids.includes(id)) {
          setError('第 ' + (ids.length + 1) + ' 张参考图与前面的图片重复，请移除重复项')
          return
        }
        ids.push(id)
      }
      setImages(ids)
      const content = { ...parsed.data, images: ids.length ? ids : undefined }
      const id = await useCatalog
        .getState()
        .changePreset(
          original && !asCopy
            ? { action: 'update', id: original.id, revision: original.revision ?? null, content }
            : { action: 'create', content },
        )
      saved(id)
    } catch (e) {
      if (controller.signal.aborted) return
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
        setConflict(true)
        void useCatalog.getState().load()
      }
      setError((e as Error).message)
    } finally {
      upload.current = null
      setBusy(false)
    }
  }
  const title = (original ? '编辑' : '新建') + LABELS[kind]
  return (
    <Modal
      label={title}
      onClose={() => void cancel()}
      top
      isolateKeys
      size={kind === 'bundle' ? 'md' : 'sm'}
      initialFocus={name}
    >
      <ModalHeader title={title} onClose={() => void cancel()} closeDisabled={busy} />
      <form
        className="flex min-h-0 flex-col"
        onPaste={(event) => {
          const files = [...event.clipboardData.files].filter((f) => f.type.startsWith('image/'))
          if (!files.length || busy) return
          event.preventDefault()
          event.stopPropagation()
          addImages(files)
        }}
        onSubmit={(event) => {
          event.preventDefault()
          if (!busy && !conflict) void save()
        }}
      >
        <div className="ui-scrollbar flex min-h-0 flex-col gap-group overflow-y-auto p-panel">
          <label className="flex flex-col gap-tight">
            <span className="font-medium">名称</span>
            <Input
              ref={name}
              aria-label="预设名称"
              placeholder={kind === 'style' ? '例如 雾中蓝晒' : '取一个容易辨认的名称'}
              value={draft.title}
              maxLength={40}
              disabled={busy}
              onChange={(e) => update({ title: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-tight">
            <span className="flex items-center justify-between font-medium">
              {note
                ? '用途说明（选填）'
                : kind === 'speech'
                  ? '语气指令'
                  : kind === 'negative'
                    ? '排除内容'
                    : kind === 'action'
                      ? '动作过程'
                      : '提示词'}
              <span className="text-xs font-normal text-ink-subtle tabular-nums">
                {draft.template.length} / {isRecipe ? 8000 : 500}
              </span>
            </span>
            <textarea
              className="ui-input ui-scrollbar min-h-24 w-full resize-y py-related text-base"
              aria-label="预设提示词"
              placeholder={
                note
                  ? '适合哪些场景'
                  : kind === 'style'
                    ? '例如 蓝晒印相，深蓝底色，纸面留出白色轮廓与细小纤维'
                    : '填写选用后写入的提示词'
              }
              value={draft.template}
              rows={isRecipe ? 6 : note ? 2 : 4}
              maxLength={isRecipe ? 8000 : 500}
              disabled={busy}
              onChange={(e) => update({ template: e.target.value })}
            />
            <span className="ui-help">
              {isRecipe
                ? '用【主体】这样的占位标出每次要替换的部分。'
                : (writingHints[kind] ?? '写成一行，选用后可以在作品中继续修改。')}
            </span>
          </label>
          <ParameterFields draft={draft} disabled={busy} update={update} />
          <PresetImageField
            kind={kind}
            images={images}
            disabled={busy}
            onAdd={addImages}
            onChange={(next) => {
              setError('')
              setImages(next)
            }}
          />
          {tones && (
            <div className="flex flex-wrap items-center gap-related">
              <span className="font-medium">预览色样</span>
              {draft.colors ? (
                <>
                  <span
                    className="preset-preview flex h-8 w-12 overflow-hidden rounded-md"
                    aria-hidden
                  >
                    {kind === 'style' ? (
                      <LookSwatch tone={draft.colors} />
                    ) : (
                      <PalettePreview colors={draft.colors} />
                    )}
                  </span>
                  {tones.map((tone, i) => (
                    <input
                      type="color"
                      key={tone}
                      title={tone}
                      aria-label={tone + '预览色'}
                      value={draft.colors![i]}
                      disabled={busy}
                      className="size-8 cursor-pointer rounded-md border border-line bg-surface p-0.5"
                      onChange={(event) =>
                        update({
                          colors: draft.colors!.map((c, j) => (j === i ? event.target.value : c)),
                        })
                      }
                    />
                  ))}
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={busy}
                    onClick={() => update({ colors: undefined })}
                  >
                    移除色样
                  </Button>
                </>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    update({
                      colors:
                        kind === 'style'
                          ? ['#d6e6f5', '#647f95', '#2b4056']
                          : ['#163049', '#547593', '#a6bbc9', '#eae5d4'],
                    })
                  }
                >
                  <Icon name="plus" size={14} />
                  添加色样
                </Button>
              )}
              <span className="ui-help">未添加参考图时，色样用于预览。</span>
            </div>
          )}
          {isRecipe && (
            <label className="flex flex-col gap-tight">
              <span className="font-medium">用途说明（选填）</span>
              <Input
                value={draft.description ?? ''}
                maxLength={160}
                disabled={busy}
                onChange={(e) => update({ description: e.target.value })}
              />
            </label>
          )}
          {visualRecipe && (
            <div className="grid grid-cols-2 gap-block">
              <div className="flex min-w-0 flex-col gap-tight">
                <span className="font-medium">画幅</span>
                <Select
                  aria-label="配方画幅"
                  value={params?.aspectRatio ?? ''}
                  disabled={busy}
                  options={[
                    { value: '', label: '沿用节点' },
                    ...ASPECTS.map((value) => ({
                      value,
                      label: value === 'auto' ? '智能' : value,
                    })),
                  ]}
                  onChange={(value) =>
                    update({ params: { ...params, aspectRatio: ASPECTS.find((a) => a === value) } })
                  }
                />
              </div>
              <div className="flex min-w-0 flex-col gap-tight">
                <span className="font-medium">生成数量</span>
                <Select
                  aria-label="配方生成数量"
                  value={String(params?.count ?? '')}
                  disabled={busy}
                  options={[
                    { value: '', label: '沿用节点' },
                    ...Array.from({ length: GENERATION_COUNTS[kind] }, (_, i) => ({
                      value: String(i + 1),
                    })),
                  ]}
                  onChange={(value) =>
                    update({ params: { ...params, count: value ? Number(value) : undefined } })
                  }
                />
              </div>
            </div>
          )}
          {original && builtinPreset(original.id) && (
            <p className="ui-help">修改只对当前账号生效，可随时恢复内置版本。</p>
          )}
        </div>
        <footer className="flex flex-none flex-wrap items-center justify-end gap-related border-t border-line px-panel py-block">
          {error && (
            <p role="alert" className="min-w-0 flex-1 basis-44 text-sm break-words text-danger">
              {error}
            </p>
          )}
          {conflict && <p className="ui-help">草稿已保留，换一个名称后可以另存为新预设。</p>}
          <Button variant="quiet" disabled={busy} onClick={() => void cancel()}>
            取消
          </Button>
          {conflict ? (
            <Button variant="primary" busy={busy} onClick={() => void save(true)}>
              另存为新预设
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              busy={busy}
              disabled={
                !draft.title.trim() || (!note && !draft.template.trim()) || (!!original && !dirty)
              }
            >
              保存预设
            </Button>
          )}
        </footer>
      </form>
    </Modal>
  )
}
