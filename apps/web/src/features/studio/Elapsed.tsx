import { useEffect, useState } from 'react'

/** 已用时长；耗时较长的步骤用它说明仍在进行 */
export function Elapsed({ since }: { since?: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!since) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [since])
  if (!since) return null
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return (
    <span className="text-xs text-ink-subtle tabular-nums" aria-hidden="true">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </span>
  )
}
