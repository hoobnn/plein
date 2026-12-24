import { useCanvas } from '../stores/canvas'
import { Button } from './Button'
import { AnimatePresence } from './motion'
import { Toast } from './Toast'

/** 全局提示在面板里的副本：页面顶上的提示条会被面板盖住 */
export function NoticeToast() {
  const notice = useCanvas((s) => s.notice)
  const action = useCanvas((s) => s.noticeAction)
  return (
    <AnimatePresence>
      {notice && (
        <Toast
          action={
            action && (
              <Button
                size="sm"
                onClick={() => {
                  useCanvas.getState().notify(null)
                  action.run()
                }}
              >
                {action.label}
              </Button>
            )
          }
        >
          {notice}
        </Toast>
      )}
    </AnimatePresence>
  )
}
