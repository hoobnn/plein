import type { ProviderInfo } from '@plein/protocol'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useWelcomeCatalog } from './useWelcomeCatalog'
import { useWelcomeReopen } from './reopen'
import { LoadingPanel } from '../../ui/LoadingPanel'
import { AnimatePresence } from '../../ui/motion'

const WelcomeDialog = lazy(() =>
  import('./WelcomeDialog').then((m) => ({ default: m.WelcomeDialog })),
)
const DONE_KEY = 'plein.welcome'

function welcomed() {
  try {
    return localStorage.getItem(DONE_KEY) === '1'
  } catch {
    return true
  }
}

function markWelcomed() {
  try {
    localStorage.setItem(DONE_KEY, '1')
  } catch {}
}

const usable = (p: ProviderInfo) => p.enabled && p.configured

/** 已完成引导的首页不读取平台目录；首次引导只在确认需要时加载配置表单。 */
export function Welcome() {
  const [eligible, setEligible] = useState(() => !welcomed())
  const manualOpen = useWelcomeReopen((s) => s.open)
  const { catalog, error, retry } = useWelcomeCatalog(eligible && !manualOpen)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    // 只在打开首页时判断：引导里填好密钥后不会突然消失。
    if (manualOpen) setEligible(false)
    else if (eligible && catalog && !catalog.providers.some(usable)) setOpen(true)
  }, [eligible, catalog, manualOpen])
  useEffect(() => {
    useWelcomeReopen.setState({ autoOpen: open })
    return () => useWelcomeReopen.setState({ autoOpen: false })
  }, [open])
  const close = () => {
    markWelcomed()
    setEligible(false)
    setOpen(false)
  }
  if (error)
    return (
      <LoadingPanel
        label={`首次使用引导暂时无法读取平台目录：${error}`}
        onRetry={retry}
        onClose={() => setEligible(false)}
      />
    )
  return (
    <Suspense fallback={open ? <LoadingPanel label="正在打开首次使用引导…" /> : null}>
      <AnimatePresence>{open && catalog && <WelcomeDialog onClose={close} />}</AnimatePresence>
    </Suspense>
  )
}
