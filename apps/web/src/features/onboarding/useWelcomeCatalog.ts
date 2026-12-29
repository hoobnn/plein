import { useEffect, useState } from 'react'
import { useCatalog } from '../../stores/catalog'

/** 首次引导短暂退避后再试两次。手动重开直接给出反馈，每次点击都能重新请求。 */
export function useWelcomeCatalog(active: boolean, manualRequest?: number) {
  const catalog = useCatalog((s) => s.catalog)
  const load = useCatalog((s) => s.load)
  const [failed, setFailed] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!active) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (attempt: number) => {
      if (stopped || (attempt > 0 && useCatalog.getState().catalog)) return
      await load()
      const current = useCatalog.getState()
      if (stopped || current.catalog || !current.error) return
      if (manualRequest === undefined && attempt < 2)
        timer = setTimeout(() => void read(attempt + 1), 1000 * 2 ** attempt)
      else setFailed(current.error)
    }
    setFailed(null)
    void read(0)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [active, load, manualRequest, revision])
  return {
    catalog,
    error: active && !catalog ? failed : null,
    retry: () => setRevision((value) => value + 1),
  }
}
