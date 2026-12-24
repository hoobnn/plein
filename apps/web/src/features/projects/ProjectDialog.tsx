import { Dialog } from '@base-ui/react/dialog'
import { m } from 'motion/react'
import type { ReactNode } from 'react'
import {
  dialogVariants,
  fadeVariants,
  useOverlayClosing,
  useOverlayModal,
  useOverlayMotion,
} from '../../ui/motion'

export function ProjectDialog({
  title,
  onClose,
  children,
  actions,
  dismissible = true,
}: {
  title: string
  onClose(): void
  children: ReactNode
  actions: ReactNode
  dismissible?: boolean
}) {
  const closing = useOverlayClosing()
  const modal = useOverlayModal()
  const popupMotion = useOverlayMotion(dialogVariants)
  const backdropMotion = useOverlayMotion(fadeVariants)
  return (
    <Dialog.Root
      open
      modal={modal}
      onOpenChange={(open, details) => {
        if (open) return
        if (closing || !dismissible) details.cancel()
        else onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop
          render={<m.div {...backdropMotion} />}
          className="ui-dialog-scrim ui-motion fixed inset-0 z-60 bg-scrim supports-backdrop-filter:backdrop-blur-xs"
        />
        <Dialog.Viewport className="app-dialog-viewport fixed inset-0 z-60 flex items-center justify-center p-4 sm:p-6">
          <Dialog.Popup
            render={<m.div {...popupMotion} />}
            aria-label={title}
            className="ui-dialog ui-motion ui-dialog-pad relative flex max-h-full w-full max-w-120 flex-col gap-group rounded-xl bg-menu text-ink ring-1 ring-line outline-none"
          >
            <Dialog.Title className="text-base leading-none font-medium break-words">
              {title}
            </Dialog.Title>
            {/* 正文区与内边距同宽负边距，长内容在对话框内滚动；窄屏 20、桌面 24 跟随 .ui-dialog-pad */}
            <div className="ui-scrollbar -mx-5 flex min-h-0 flex-col gap-block overflow-y-auto px-5 text-sm sm:-mx-6 sm:px-6">
              {children}
            </div>
            <div className="flex flex-wrap justify-end gap-related">{actions}</div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
