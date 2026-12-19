import type { DesktopSaved } from '@plein/protocol'
import { Button } from '../ui/Button'
import { AnimatePresence } from '../ui/motion'
import { Toast } from '../ui/Toast'

export function DesktopSavedToast({
  saved,
  showLabel,
  onShow,
  onClose,
}: {
  saved: DesktopSaved | null
  showLabel: string
  onShow(path: string): void
  onClose(): void
}) {
  const path = saved?.savePath
  return (
    <AnimatePresence>
      {saved ? (
        <Toast
          action={
            path && (
              <Button
                variant="quiet"
                size="sm"
                onClick={() => {
                  onShow(path)
                  onClose()
                }}
              >
                {showLabel}
              </Button>
            )
          }
        >
          {saved.state === 'completed' ? `已保存「${saved.name}」` : `「${saved.name}」保存失败`}
        </Toast>
      ) : null}
    </AnimatePresence>
  )
}
