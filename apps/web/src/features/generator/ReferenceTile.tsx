import { type ResultValue } from '@plein/doc'
import { API, type InputReferenceOrigin, type InputSentReference } from '@plein/protocol'
import { useSortable } from '@dnd-kit/sortable'
import { useState } from 'react'
import { assetUrls } from '../../api/client'
import { type Upstream } from '../../canvas/nodes'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Popover } from '../../ui/Popover'
import { AnimatePresence } from '../../ui/motion'
/** 来源说明（写进瓦片 title 与管理菜单）：一张图可能同时来自连线、@ 引用、角色选择与续镜。 */
const ORIGIN_LABEL: Record<InputReferenceOrigin, string> = {
  edge: '连线',
  mention: '@ 引用',
  role: '角色图',
  continuation: '续镜',
  binding: '绑定',
  preset: '创作预设',
}

/** 视频非参考模式下图片的用途；这时提示词里没有平台编号。 */
const FRAME_ROLE_LABEL: Record<NonNullable<InputSentReference['role']>, string> = {
  firstFrame: '首帧',
  lastFrame: '尾帧',
}

function preview(v: ResultValue | undefined) {
  if (!v) return null
  if (v.type === 'image') return assetUrls.variant(v.assetId, 'thumb-256')
  if (v.type === 'video') return assetUrls.variant(v.assetId, 'poster')
  return null
}

/**
 * 一张送入模型的参考素材：编号徽标与最终提示词一致，单张的名称写在图旁，同组多张的写在图下；
 * 来源（连线 / @ 引用 / 角色图 / 续镜）放在 title 与管理菜单里，不占瓦片位置。
 */
export function ReferenceTile({
  item,
  caption,
  group,
  up,
  index,
  draggable,
  onLocate,
  onRemove,
  onPreview,
  onReplace,
  onUpload,
  onMove,
  canPrevious,
  canNext,
  canRequire,
  required,
  onToggleRequired,
  onReference,
  role,
  onPickRole,
}: {
  item: InputSentReference
  /** 图旁（同组多张时在图下）显示的名称：优先是正文里的引用原文 */
  caption: string
  /** 0 = 同组的后续成员（不写名称）；1 = 单张；n > 1 = 组长，名称横跨 n 张 */
  group: number
  /** 连线来的素材才有；只靠 @ 送入的没有连线，只能显示与定位 */
  up?: Upstream
  index: number
  draggable: boolean
  onLocate?(): void
  onRemove?(): void
  onPreview(): void
  onReplace?(): void
  onUpload?(): void
  onMove?(delta: number): void
  canPrevious: boolean
  canNext: boolean
  canRequire: boolean
  required: boolean
  onToggleRequired?(): void
  onReference?(): void
  /** 这张图来自角色：名字改成打开该角色选择器的入口，count 是「送入数/可选数」 */
  role?: { name: string; count?: string }
  onPickRole?(anchor: HTMLElement): void
}) {
  // 不透传 attributes：键盘排序走 Alt+方向键与管理菜单，不走 dnd-kit 的 Enter/Space（避免劫持预览）
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({
      id: up?.edgeId ?? `sent:${item.assetId}`,
      disabled: !draggable || !up,
    })
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const act = (action: () => void) => {
    setAnchor(null)
    action()
  }
  const v = up?.value
  const kind =
    v?.type === 'image' || v?.type === 'video' || v?.type === 'audio'
      ? v.type
      : (item.kind ?? 'image')
  const img = up
    ? preview(v)
    : kind === 'video'
      ? assetUrls.variant(item.assetId, 'poster')
      : kind === 'audio'
        ? null
        : item.origins.includes('preset')
          ? API.presetImage(item.assetId, true)
          : assetUrls.variant(item.assetId, 'thumb-256')
  const name = item.name
  // 首尾帧按用途显示，不显示平台参考编号（这时提示词不编号）。
  const badge = item.role ? FRAME_ROLE_LABEL[item.role] : item.token
  const origin = item.origins
    .map((o) => ORIGIN_LABEL[o])
    .filter(Boolean)
    .join('、')
  // 单张的名称放在图旁，最多两行；同组多张时名称横跨在图下，保持单行
  const captionClass = group === 1 ? 'line-clamp-2 min-w-0 break-words' : 'w-full truncate'
  const previewLabel = up
    ? v
      ? `预览「${name}」`
      : up.source.adopted === null && up.source.results?.length
        ? `「${name}」有候选待采用，点击定位来源`
        : up.source.results?.length && up.outputLabel
          ? `「${name}」当前候选缺少可确认的「${up.outputLabel}」输出，点击定位来源`
          : `「${name}」还没有结果，点击定位来源`
    : `预览「${name}」`
  return (
    <div
      ref={setNodeRef}
      role="group"
      aria-label={`参考 ${index}：${name}`}
      data-asset-id={item.assetId}
      title={[badge, caption, origin && `来自 ${origin}`].filter(Boolean).join(' · ')}
      style={{
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        transition,
        zIndex: isDragging ? 1 : undefined,
      }}
      className={`group/tile relative flex flex-none text-xs text-ink-subtle ${
        group === 1 ? 'max-w-52 items-center gap-related' : 'w-12 flex-col items-start gap-tight'
      }`}
    >
      <div className="relative size-12 shrink-0">
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...(draggable && up ? listeners : {})}
          onClick={onPreview}
          aria-label={previewLabel}
          title={previewLabel}
          onKeyDown={(e) => {
            if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
              e.preventDefault()
              onMove?.(e.key === 'ArrowLeft' ? -1 : 1)
            }
          }}
          className="relative block size-12 shrink-0 overflow-hidden rounded-md bg-surface-2 shadow-1"
        >
          {img ? (
            <img src={img} alt="" className="size-full object-cover" />
          ) : (
            <span className="flex size-full items-center justify-center text-ink-subtle">
              <Icon name={kind} />
            </span>
          )}
          {!v && up && <span className="absolute inset-0 bg-canvas/50" />}
        </button>
        <span
          data-token={item.token}
          data-role={item.role}
          className="pointer-events-none absolute inset-x-0 top-0 z-10 truncate rounded-t-md bg-black/65 text-center text-2xs font-medium text-white tabular-nums"
        >
          {/* 缩略图只有 48 宽：@ 只留给读屏，省下的宽度让编号完整显示 */}
          {badge.startsWith('@') && <span className="sr-only">@</span>}
          {badge.replace(/^@/, '')}
        </span>
        {(onRemove || onReplace || onLocate || onPickRole || (canRequire && onToggleRequired)) && (
          <button
            type="button"
            onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
            aria-label={`管理参考 ${index}`}
            aria-expanded={!!anchor}
            title={`管理参考 ${index}：${name}`}
            className="absolute bottom-0.5 left-0.5 z-20 flex size-5 items-center justify-center rounded-md bg-surface/95 text-sm text-ink opacity-0 shadow-1 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 aria-expanded:opacity-100"
          >
            <Icon name="more" size={14} />
          </button>
        )}
      </div>
      {group !== 0 &&
        (onPickRole && role ? (
          <button
            type="button"
            onClick={(e) => onPickRole(e.currentTarget)}
            title={`选择「${role.name}」要带的参考图`}
            style={
              group > 1 ? { width: `calc(${group} * 3rem + ${group - 1} * 0.5rem)` } : undefined
            }
            className={`${captionClass} text-left hover:text-accent`}
          >
            {caption}
            {role.count && <span className="ml-1 tabular-nums">{role.count}</span>}
          </button>
        ) : onReference ? (
          <button
            type="button"
            onClick={onReference}
            aria-label={`@${name}`}
            title={`在提示词末尾插入 @${name}`}
            style={
              group > 1 ? { width: `calc(${group} * 3rem + ${group - 1} * 0.5rem)` } : undefined
            }
            className={`${captionClass} text-left hover:text-accent`}
          >
            {caption}
          </button>
        ) : (
          <span
            className={captionClass}
            title={caption}
            style={
              group > 1 ? { width: `calc(${group} * 3rem + ${group - 1} * 0.5rem)` } : undefined
            }
          >
            {caption}
          </span>
        ))}
      <AnimatePresence>
        {anchor && (
          <Popover
            anchor={anchor}
            onClose={() => setAnchor(null)}
            label={`管理参考 ${index}`}
            width={220}
          >
            <div className="flex flex-col">
              <p className="truncate px-2 py-1 text-xs text-ink-subtle" title={name}>
                {name}
              </p>
              {origin && <p className="px-2 pb-1 text-2xs text-ink-subtle">来自：{origin}</p>}
              {draggable && onMove && (
                <>
                  <Button
                    variant="menu"
                    disabled={!canPrevious}
                    aria-label={`向前移动参考 ${index}`}
                    onClick={() => act(() => onMove(-1))}
                  >
                    <Icon name="chevronLeft" size={14} />
                    向前移动
                  </Button>
                  <Button
                    variant="menu"
                    disabled={!canNext}
                    aria-label={`向后移动参考 ${index}`}
                    onClick={() => act(() => onMove(1))}
                  >
                    <Icon name="chevronRight" size={14} />
                    向后移动
                  </Button>
                </>
              )}
              {onReplace && (
                <Button
                  variant="menu"
                  aria-label={`替换参考 ${index}`}
                  onClick={() => act(onReplace)}
                >
                  <Icon name="retry" size={14} />
                  从画布替换
                </Button>
              )}
              {onUpload && (
                <Button
                  variant="menu"
                  aria-label={`上传替换参考 ${index}`}
                  onClick={() => act(onUpload)}
                >
                  <Icon name="upload" size={14} />
                  上传替换
                </Button>
              )}
              {onPickRole && role && (
                <Button
                  variant="menu"
                  onClick={() => {
                    const target = anchor
                    setAnchor(null)
                    if (target) onPickRole(target)
                  }}
                >
                  <Icon name="image" size={14} />
                  选择{role.name}的参考图…
                </Button>
              )}
              {onToggleRequired && (
                <Button
                  variant="menu"
                  aria-label={required ? '取消必需参考' : '设为必需参考'}
                  onClick={() => act(onToggleRequired)}
                >
                  <Icon name="star" size={14} />
                  {required ? '取消必需参考' : '设为必需参考'}
                </Button>
              )}
              {onLocate && (
                <Button
                  variant="menu"
                  aria-label={`定位参考 ${index}`}
                  onClick={() => act(onLocate)}
                >
                  <Icon name="locate" size={14} />
                  定位来源
                </Button>
              )}
              {onRemove && (
                <Button
                  variant="menu"
                  className="text-danger"
                  aria-label={
                    item.origins.includes('preset')
                      ? `移除预设参考图「${name}」`
                      : `断开「${name}」`
                  }
                  onClick={() => act(onRemove)}
                >
                  <Icon name="x" size={14} />
                  {item.origins.includes('preset') ? '从当前节点移除' : '断开参考'}
                </Button>
              )}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </div>
  )
}

/** 一段上游文本：前 20 个字，点击定位，右侧断开 */
export function TextChip({
  up,
  onLocate,
  onRemove,
}: {
  up: Upstream
  onLocate(): void
  onRemove(): void
}) {
  const v = up.value
  const name = up.source.name ?? '上游'
  const text = v?.type === 'text' ? v.text.trim().slice(0, 20) || '（空）' : `${name}（未生成）`
  return (
    <span className="ui-chip group max-w-56 pr-tight">
      <button
        type="button"
        onClick={onLocate}
        title={`定位到「${name}」`}
        className={`truncate text-left ${v ? 'text-ink' : 'text-ink-subtle'}`}
      >
        {text}
      </button>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`断开「${name}」`}
        title="断开"
        className="ui-chip-remove"
      >
        <Icon name="x" size={12} />
      </button>
    </span>
  )
}
