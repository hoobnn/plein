import { useShallow } from 'zustand/react/shallow'
import { LoadingPanel } from '../../ui/LoadingPanel'
import { AnimatePresence } from '../../ui/motion'
import { useWelcomeReopen } from './reopen'
import { WelcomeDialog } from './WelcomeDialog'
import { useWelcomeCatalog } from './useWelcomeCatalog'

/** 手动重开的新手引导：读取目录后展示，关闭只收起，不影响首次引导的记录 */
export function WelcomeReopenHost() {
  const { open, dismiss, request } = useWelcomeReopen(
    useShallow((s) => ({ open: s.open, dismiss: s.dismiss, request: s.request })),
  )
  const { catalog, error, retry } = useWelcomeCatalog(open, request)
  if (error)
    return (
      <LoadingPanel
        label={`新手引导暂时无法读取平台目录：${error}`}
        onRetry={retry}
        onClose={dismiss}
      />
    )
  return <AnimatePresence>{open && catalog && <WelcomeDialog onClose={dismiss} />}</AnimatePresence>
}
