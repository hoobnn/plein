import type { SessionInfo } from '@plein/protocol'
import { create } from 'zustand'
import { api, setUnauthorizedHandler } from '../api/client'
import { advanceSessionVersion, setSyncEpoch } from '../api/http'
import { queryClient } from '../api/query'
import { useCatalog } from './catalog'

type Status = 'loading' | 'ready' | 'offline'

interface SessionStore {
  status: Status
  info: SessionInfo | null
  error: string | null
  refreshing: boolean
  signingOut: boolean
  logout(): Promise<void>
  refresh(): Promise<void>
}

let logoutPending: Promise<void> | null = null
let refreshVersion = 0

export const useSession = create<SessionStore>((set, get) => ({
  status: 'loading',
  info: null,
  error: null,
  refreshing: false,
  signingOut: false,
  logout() {
    if (logoutPending) return logoutPending
    refreshVersion++
    advanceSessionVersion()
    set({ signingOut: true, refreshing: false })
    logoutPending = (async () => {
      await api.logout()
      queryClient.clear()
      await get().refresh()
    })().finally(() => {
      logoutPending = null
      set({ signingOut: false })
    })
    return logoutPending
  },
  async refresh() {
    const version = ++refreshVersion
    set({ refreshing: true })
    try {
      const info = await api.session()
      if (version !== refreshVersion) return
      const previous = get().info
      const restored = previous && previous.syncEpoch !== info.syncEpoch
      setSyncEpoch(info.syncEpoch)
      if (restored) queryClient.clear()
      if (restored || previous?.principal?.id !== info.principal?.id) useCatalog.getState().clear()
      set({ info, status: 'ready', error: null })
    } catch (err) {
      if (version === refreshVersion) set({ status: 'offline', error: (err as Error).message })
    } finally {
      if (version === refreshVersion) {
        advanceSessionVersion()
        set({ refreshing: false })
      }
    }
  },
}))

setUnauthorizedHandler(() => {
  // 同批请求共享正在进行的会话读取。登录或重试主动调用 refresh 时仍可接管。
  const session = useSession.getState()
  if (!session.refreshing && !session.signingOut) void session.refresh()
})
