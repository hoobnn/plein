import type { MediaLibraryItem, MediaSource } from '@plein/protocol'
import { create } from 'zustand'

/** 从别处打开素材来挑选：选完交回给发起的地方 */
export interface MediaPick {
  title: string
  kind: 'image' | 'video' | 'audio'
  multiple?: boolean
  onPick(items: MediaLibraryItem[]): void
}

interface MediaContext {
  projectId?: string
  pick?: MediaPick
}

interface MediaLibraryStore {
  open: MediaContext | null
  target: (Pick<MediaSource, 'canvasId' | 'nodeId'> & { assetId: string }) | null
  show(context?: MediaContext): void
  close(): void
  locate(target: MediaLibraryStore['target']): void
}

export const useMediaLibrary = create<MediaLibraryStore>((set) => ({
  open: null,
  target: null,
  show: (context = {}) => set({ open: context }),
  close: () => set({ open: null }),
  locate: (target) => set({ target, open: null }),
}))
