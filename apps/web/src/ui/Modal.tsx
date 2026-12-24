import { composingKey } from '@plein/canvas-core/keyboard'
import { Dialog } from '@base-ui/react/dialog'
import { m } from 'motion/react'
import { type ReactNode, useEffect, useRef } from 'react'
import { Button } from './Button'
import { cn } from './cn'
import { NoticeToast } from './NoticeToast'
import { Icon } from './icons'
import {
  degradedOverlayMotion,
  dialogVariants,
  fadeVariants,
  useMissingMotionHost,
  useOverlayClosing,
  useOverlayModal,
  useOverlayMotion,
} from './motion'
import { claimMenuEscape, hasMenuEscapeLayer, isMenuEscape } from './menuEscape'

/**
 * 盖住整个窗口的面板（设置、生成历史、分镜表、序列、快捷键），基于 Base UI Dialog：
 * 遮罩淡入、面板弹出，点遮罩关闭；打开时焦点移进面板并圈在里面，关闭后还给原来的元素，背后页面不滚动。
 * Esc 关闭最上面的一层（面板里的下拉、弹层先关）；要先关面板里其他子层的面板，在捕获阶段自己拦下 Esc。
 * 打开处包一层 `<AnimatePresence>`，关闭时遮罩淡出、面板收起。
 */
export function Modal({
  label,
  onClose,
  align = 'center',
  top = false,
  isolateKeys = false,
  fullScreen = false,
  size,
  tall = false,
  initialFocus,
  finalFocus,
  notice = true,
  className = '',
  children,
}: {
  label: string
  onClose(): void
  /** bottom：贴着底部工具条弹出（快捷键面板） */
  align?: 'center' | 'bottom'
  /** 盖在其他面板之上（设置可以从任何页面打开） */
  top?: boolean
  /** 焦点在面板里时，画布不响应键盘（删除、方向键等） */
  isolateKeys?: boolean
  /** 占满应用窗口，适合需要大面积操作的编辑器 */
  fullScreen?: boolean
  /** 宽度档位：sm 640 · md 880 · lg 1120 · xl 1440（--dialog-w-*），始终不超过视口；不传则由 className 自定 */
  size?: 'sm' | 'md' | 'lg' | 'xl'
  /** 固定为统一的面板高度（--dialog-h），内容多的资料库、设置、检查点用；其余按内容高度 */
  tall?: boolean
  /** 编辑类面板可直接聚焦正文，省去再次点击 */
  initialFocus?: Dialog.Popup.Props['initialFocus']
  /** 关闭后继续同一项编辑时，可返回对应的行内输入框。 */
  finalFocus?: Dialog.Popup.Props['finalFocus']
  /** 在面板里显示全局提示；面板自己安排位置时关掉 */
  notice?: boolean
  /** 面板的尺寸和布局 */
  className?: string
  children: ReactNode
}) {
  const closing = useOverlayClosing()
  const modal = useOverlayModal()
  // 打开处漏了 Motion 宿主时，m 组件会停在初始帧（opacity 0）：降级成可见的无动画浮层。
  const missingHost = useMissingMotionHost(dialogVariants)
  const dialogMotion = useOverlayMotion(dialogVariants)
  const fadeMotion = useOverlayMotion(fadeVariants)
  const popupMotion = missingHost ? degradedOverlayMotion : dialogMotion
  const backdropMotion = missingHost ? degradedOverlayMotion : fadeMotion
  const popup = useRef<HTMLDivElement>(null)
  const escapeOwners = useRef(new WeakMap<Event, HTMLElement>())
  useEffect(() => {
    // 在 Base UI 的 document 监听之前记录归属；退场动画中的菜单仍拥有本次 Esc。
    const capture = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 同级 React 根中的弹窗并不构成 Base UI 的嵌套树，按实际显示层级确定归属。
        // 在按键开始时固定，避免顶层收起后同一次按键又关闭下一层。
        const layers = [...document.querySelectorAll<HTMLElement>('[data-plein-modal-layer]')]
        const owner = layers.reduce<HTMLElement | undefined>(
          (top, el) =>
            !top || Number(el.dataset.pleinModalLayer) >= Number(top.dataset.pleinModalLayer)
              ? el
              : top,
          undefined,
        )
        if (owner) escapeOwners.current.set(event, owner)
      }
      if (event.key === 'Escape' && !composingKey(event) && hasMenuEscapeLayer())
        claimMenuEscape(event)
    }
    window.addEventListener('keydown', capture, true)
    return () => window.removeEventListener('keydown', capture, true)
  }, [])
  return (
    <Dialog.Root
      open
      modal={modal}
      onOpenChange={(open, details) => {
        if (closing) {
          details.cancel()
          return
        }
        const event = details.event
        // 内层若在 Base UI 请求关闭前 preventDefault，约定为已处理本次 Esc，父弹窗保留。
        // 内层自己关闭时应直接调用 onClose；只需阻止浏览器默认行为的处理器不能借此请求父层关闭。
        // Base UI 自己的 preventDefault 在 onOpenChange 之后，不会拦住普通 Esc。
        if (
          !open &&
          details.reason === 'escape-key' &&
          (event.defaultPrevented || (event instanceof KeyboardEvent && composingKey(event)))
        ) {
          details.cancel()
          return
        }
        const owner = escapeOwners.current.get(event)
        if (!open && details.reason === 'escape-key' && owner && owner !== popup.current) {
          details.cancel()
          details.allowPropagation()
          return
        }
        // 同一个 Esc 只关闭按键开始时最上层的菜单，不影响之后退出父面板。
        if (!open && details.reason === 'escape-key' && isMenuEscape(details.event)) {
          details.cancel()
          return
        }
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop
          // 面板里再开面板时也要遮住下面一层，否则两层同色叠在一起分不清
          forceRender
          render={<m.div {...backdropMotion} />}
          className={`ui-dialog-scrim ui-motion pointer-events-auto fixed inset-0 bg-scrim supports-backdrop-filter:backdrop-blur-xs ${top ? 'z-50' : 'z-40'}`}
        />
        <Dialog.Viewport
          data-fullscreen={fullScreen || undefined}
          className={`app-dialog-viewport pointer-events-auto fixed inset-0 flex justify-center ${fullScreen ? 'p-0' : 'p-4 sm:p-6'} ${
            top ? 'z-50' : 'z-40'
          } ${align === 'bottom' ? 'items-end pb-16 sm:pb-16' : 'items-center'}`}
        >
          <Dialog.Popup
            ref={popup}
            render={<m.div {...popupMotion} />}
            data-plein-modal-layer={closing ? undefined : top ? 50 : 40}
            data-fullscreen={fullScreen || undefined}
            data-size={size}
            data-tall={tall || undefined}
            aria-label={label}
            onKeyDown={(e) => {
              // 按钮上的原生撤销可能重新激活并修改背景中最后编辑过的文本框。
              const target = e.target
              if (
                !composingKey(e.nativeEvent) &&
                (e.metaKey || e.ctrlKey) &&
                ['z', 'y'].includes(e.key.toLowerCase()) &&
                target instanceof HTMLElement &&
                !target.isContentEditable &&
                !(target instanceof HTMLInputElement) &&
                !(target instanceof HTMLTextAreaElement)
              )
                e.preventDefault()
            }}
            initialFocus={initialFocus}
            finalFocus={finalFocus}
            data-plein-active={isolateKeys ? '' : undefined}
            className={cn(
              'ui-dialog ui-motion relative flex max-h-full w-full flex-col overflow-hidden bg-menu text-sm text-ink ring-1 ring-line outline-none',
              fullScreen ? 'rounded-none' : 'rounded-xl',
              // 工作面板有大段阅读和输入，用实色底，不透出背后的画面
              (fullScreen || size) && 'bg-surface',
              className,
            )}
          >
            {children}
            {notice && <NoticeToast />}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

/** 面板标题行：标题、紧跟标题的说明，右侧操作和关闭按钮 */
export function ModalHeader({
  title,
  meta,
  onClose,
  closeDisabled = false,
  divider = true,
  children,
}: {
  title: ReactNode
  meta?: ReactNode
  onClose(): void
  closeDisabled?: boolean
  /** 下面是滚动内容时加分隔线 */
  divider?: boolean
  children?: ReactNode
}) {
  return (
    <header
      className={`ui-dialog-head relative flex min-h-14 flex-none flex-wrap items-center gap-x-3 gap-y-2 max-sm:py-3 ${
        divider ? 'border-b border-line' : ''
      }`}
    >
      {/* 窄屏操作会换到下一行：标题行与关闭按钮同高 32，两者始终对齐 */}
      <h2 className="min-w-0 flex-1 basis-full content-center text-base leading-none font-medium break-words max-sm:min-h-8 sm:basis-auto">
        {title}
      </h2>
      {meta}
      {children && (
        <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center gap-2">
          {children}
        </div>
      )}
      <Button
        aria-label="关闭"
        title="关闭（Esc）"
        disabled={closeDisabled}
        onClick={onClose}
        variant="quiet"
        iconOnly
        className="absolute top-3 right-3"
      >
        <Icon name="x" />
      </Button>
    </header>
  )
}
