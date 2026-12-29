import type { Catalog, PresetChange } from '@plein/protocol'
import { create } from 'zustand'
import { api } from '../api/client'

interface CatalogStore {
  catalog: Catalog | null
  error: string | null
  clear(): void
  load(): Promise<void>
  changePreset(change: PresetChange): Promise<string>
}

let latestLoad = 0
let session = 0
let presetChanges: BroadcastChannel | undefined

/** 同源窗口只交换更新通知，始终通过当前会话重新读取自己的目录。 */
export function watchPresetChanges() {
  if (typeof BroadcastChannel === 'undefined') return
  const channel = new BroadcastChannel('plein:presets')
  presetChanges = channel
  channel.onmessage = () => {
    const { catalog, load } = useCatalog.getState()
    if (catalog) void load()
  }
  return () => {
    if (presetChanges === channel) presetChanges = undefined
    channel.close()
  }
}

/** 已安装插件提供的节点、平台、模板；设置变更后重新加载 */
export const useCatalog = create<CatalogStore>((set) => ({
  catalog: null,
  error: null,
  clear() {
    ++session
    ++latestLoad
    set({ catalog: null, error: null })
  },
  async changePreset(change) {
    const owner = session
    const { id, prompts, presetEdits } = await api.changePreset(change)
    if (owner !== session) return id
    ++latestLoad
    set(({ catalog }) =>
      catalog ? { catalog: { ...catalog, prompts, presetEdits }, error: null } : {},
    )
    presetChanges?.postMessage('changed')
    return id
  },
  async load() {
    const request = ++latestLoad
    try {
      const catalog = await api.catalog()
      if (request === latestLoad) set({ catalog, error: null })
    } catch (err) {
      if (request === latestLoad) set({ error: (err as Error).message })
    }
  },
}))
