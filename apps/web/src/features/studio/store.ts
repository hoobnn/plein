import { create } from 'zustand'
import { switchMode, useCanvas } from '../../stores/canvas'

/** 镜头分两步定：先定画面，再定视频；各占一页 */
export type Stage = 'image' | 'video'
export type StudioTab = 'story' | 'subjects' | Stage | 'film'
/** 每一步做到哪了：做完了、正在做，或有几个等用户定 */
export type TabState = 'done' | 'busy' | number

/** 工作室里的当前选择；只影响显示，不进文档。 */
interface StudioStore {
  shot: string | null
  subject: string | null
  stage: Stage
  /** 看全部镜头；点开某一镜就只看它 */
  wide: boolean
  /** 单镜旁边的内容面板开着 */
  details: boolean
  /** 「拍法」展开着 */
  directing: boolean
  tabs: Partial<Record<StudioTab, TabState>>
  /** 换了形象、正在更新镜头描述的主体 */
  recasting: string | null
  selectShot(key: string | null): void
  selectSubject(key: string | null): void
}

const DETAILS_KEY = 'plein:shot-details:v1'
const storedDetails = () => {
  try {
    return localStorage.getItem(DETAILS_KEY) === '1'
  } catch {
    return false
  }
}

export const useStudio = create<StudioStore>((set) => ({
  shot: null,
  subject: null,
  stage: 'image',
  wide: true,
  details: storedDetails(),
  directing: false,
  tabs: {},
  recasting: null,
  selectShot: (shot) => set({ shot }),
  selectSubject: (subject) => set({ subject }),
}))

export function toggleDetails() {
  const details = !useStudio.getState().details
  useStudio.setState({ details })
  try {
    localStorage.setItem(DETAILS_KEY, details ? '1' : '0')
  } catch {
    // 存不下就只在本次有效
  }
}

/** 去「画面」或「视频」页，先看全部镜头。 */
export function goStage(stage: Stage) {
  useStudio.setState({ stage, wide: true })
  switchMode('shots')
}

/** 点开某一镜。 */
export function focusShot(key: string, stage: Stage = useStudio.getState().stage) {
  useStudio.setState({ shot: key, stage, wide: false })
  switchMode('shots')
}

/** 从画布跳到某一镜；不给镜头时停在上次看的那一镜。 */
export function openShot(boardId: string, shotId?: string) {
  const last = useStudio.getState().shot
  const shots = useCanvas.getState().engine?.doc.get(boardId)?.params?.shots
  const first = Array.isArray(shots) ? (shots[0] as { id?: string } | undefined)?.id : undefined
  const id = shotId ?? (last?.startsWith(`${boardId}/`) ? undefined : first)
  const key = id ? `${boardId}/${id}` : last
  if (key) focusShot(key)
  else goStage('image')
}
