import { PRESET_IMAGE_LIMIT, type PresetKind } from '@plein/nodes'
import { API } from '@plein/protocol'
import { useEffect, useRef, useState } from 'react'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Modal, ModalHeader } from '../../ui/Modal'
import { AnimatePresence } from '../../ui/motion'

/** 选文件时只在浏览器中预览，点保存才上传。已有图片沿用选中时的编号。 */
export type DraftImage = { file: File; key: string } | string

function DraftPreview({ image, large = false }: { image: DraftImage; large?: boolean }) {
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState('')
  useEffect(() => {
    if (typeof image === 'string') return
    const temp = URL.createObjectURL(image.file)
    setUrl(temp)
    return () => URL.revokeObjectURL(temp)
  }, [image])
  const src = typeof image === 'string' ? API.presetImage(image, !large) : url
  if (!src) return null
  if (src === failed) return <span className="text-xs text-danger">无法加载</span>
  return (
    <img
      src={src}
      alt={large ? '预设参考图原图' : ''}
      draggable={false}
      className={large ? 'size-full object-contain' : 'size-full object-cover'}
      onError={() => setFailed(src)}
    />
  )
}

export function imageHint(kind: PresetKind) {
  if (kind === 'negative') return '仅作排除示例，不会作为正面参考送入模型。'
  if (kind === 'speech' || kind === 'pacing' || kind === 'transition')
    return '仅供识别和查看，不会发送给模型或加入成片。'
  if (kind === 'music') return '配乐时仅供查看，图片不会发送给音乐模型。'
  if (kind === 'script') return '套用后，支持看图的对话模型会使用这些图片。'
  if (kind === 'video' || kind === 'camera.move')
    return '仅在视频的多模态参考模式送入，不会替换首尾帧。'
  if (kind === 'image') return '套用时带入图片，排在手动参考之后。'
  return '用于图片生成和视频的多模态参考，排在手动参考之后。'
}

export function PresetImageField({
  images,
  kind,
  disabled,
  onChange,
  onAdd,
}: {
  images: DraftImage[]
  kind: PresetKind
  disabled: boolean
  onChange(images: DraftImage[]): void
  onAdd(files: File[]): void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<number | null>(null)
  const room = PRESET_IMAGE_LIMIT - images.length
  const move = (index: number, delta: number) => {
    const next = [...images]
    const [image] = next.splice(index, 1)
    next.splice(index + delta, 0, image!)
    onChange(next)
  }
  return (
    <div
      role="group"
      aria-label="预设参考图"
      className="flex flex-col gap-related"
      data-file-drop={!disabled && room > 0 ? '' : undefined}
      onDrop={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onAdd([...event.dataTransfer.files])
      }}
    >
      <div className="flex items-baseline gap-related">
        <span className="font-medium">参考图</span>
        <span className="text-xs text-ink-subtle tabular-nums">
          {images.length} / {PRESET_IMAGE_LIMIT}
        </span>
        {images.length > 0 && <span className="ui-help">首张用作封面，点击图片可放大</span>}
      </div>
      <div className="flex flex-wrap items-start gap-related">
        {images.map((image, index) => (
          <div
            key={typeof image === 'string' ? image : image.key}
            className="flex w-24 flex-none flex-col gap-tight"
          >
            <button
              type="button"
              className="relative grid h-16 place-items-center overflow-hidden rounded-md bg-surface-2 hover:ring-2 hover:ring-accent"
              aria-label={'预览参考图 ' + (index + 1)}
              disabled={disabled}
              onClick={() => setPreview(index)}
            >
              <DraftPreview image={image} />
              {index === 0 && (
                <span className="absolute bottom-1 left-1 rounded-sm bg-black/65 px-1 text-2xs text-white">
                  封面
                </span>
              )}
            </button>
            <div className="flex justify-between">
              {images.length > 1 && (
                <>
                  <Button
                    size="xs"
                    variant="quiet"
                    iconOnly
                    disabled={disabled || index === 0}
                    title="前移"
                    aria-label={'前移参考图 ' + (index + 1)}
                    onClick={() => move(index, -1)}
                  >
                    <Icon name="chevronLeft" size={14} />
                  </Button>
                  <Button
                    size="xs"
                    variant="quiet"
                    iconOnly
                    disabled={disabled || index === images.length - 1}
                    title="后移"
                    aria-label={'后移参考图 ' + (index + 1)}
                    onClick={() => move(index, 1)}
                  >
                    <Icon name="chevronRight" size={14} />
                  </Button>
                </>
              )}
              <Button
                size="xs"
                variant="quiet"
                disabled={disabled}
                title="移除参考图"
                aria-label={'移除参考图 ' + (index + 1)}
                onClick={() => onChange(images.filter((_, i) => i !== index))}
              >
                <Icon name="x" size={12} />
                移除
              </Button>
            </div>
          </div>
        ))}
        {room > 0 && (
          <button
            type="button"
            disabled={disabled}
            aria-label="添加参考图"
            className={`flex h-16 items-center justify-center gap-related rounded-md border border-dashed border-line text-xs text-ink-muted hover:border-accent hover:bg-surface-2 ${images.length ? 'w-24 flex-col' : 'w-full'}`}
            onClick={() => input.current?.click()}
          >
            <Icon name="plus" size={16} />
            {images.length ? '添加参考图' : '点击添加、拖入或粘贴 JPG、PNG、WebP 图片'}
          </button>
        )}
      </div>
      <input
        ref={input}
        hidden
        type="file"
        aria-label="上传预设参考图"
        accept="image/jpeg,image/png,image/webp"
        disabled={disabled || !room}
        multiple
        onChange={(event) => {
          onAdd([...(event.target.files ?? [])])
          event.target.value = ''
        }}
      />
      <p className="ui-help">{imageHint(kind)}</p>
      <AnimatePresence>
        {preview !== null && images[preview] && (
          <Modal top size="md" isolateKeys label="查看预设参考图" onClose={() => setPreview(null)}>
            <ModalHeader
              title={'参考图 ' + (preview + 1) + ' / ' + images.length}
              onClose={() => setPreview(null)}
            />
            <div className="grid h-[65vh] min-h-0 place-items-center overflow-hidden bg-surface-2">
              <DraftPreview key={preview} image={images[preview]!} large />
            </div>
          </Modal>
        )}
      </AnimatePresence>
    </div>
  )
}
