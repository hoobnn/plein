import type { Engine } from '@plein/canvas-core'
import type { LibraryItem } from '@plein/protocol'
import { api } from '../../api/client'
import { cacheCanvas, cacheProject, invalidateProjects } from '../../api/query'
import { useCanvas } from '../../stores/canvas'
import { useLibrary } from '../library/store'
import { SUBJECT_KINDS, subjectImages } from './model'
import { type FilmSettings, inheritedSettings } from './settings'

/** 续集和同一项目的其他画布：沿用已保存的主体、画风和生成设置，不必重新设定。 */

/** 资产库里同类同名的主体，本项目的排前面 */
export function savedMatches(
  items: readonly LibraryItem[],
  projectId: string | null,
  subject: { name: string; kind: string },
) {
  const name = subject.name.trim()
  return items
    .filter((item) => item.kind === subject.kind && item.name.trim() === name)
    .sort((a, b) => Number(b.projectId === projectId) - Number(a.projectId === projectId))
}

/** 能确定是同一个主体的：本项目里只有一个同名的 */
export function ownMatch(
  items: readonly LibraryItem[],
  projectId: string | null,
  subject: { name: string; kind: string },
) {
  if (!projectId) return undefined
  const own = savedMatches(items, projectId, subject).filter((item) => item.projectId === projectId)
  return own.length === 1 ? own[0] : undefined
}

export async function loadLibrary() {
  if (!useLibrary.getState().loaded) await useLibrary.getState().load()
  return useLibrary.getState()
}

/** 剧本提到的主体里，本项目存过、画布上还没有的 */
export async function savedInStory(engine: Engine, text: string) {
  const { items, projectId } = await loadLibrary()
  const placed = new Set([...engine.doc.elements()].map((el) => el.name?.trim()))
  return items.filter(
    (item) =>
      ['character', 'scene', 'prop'].includes(item.kind) &&
      item.name.trim().length > 1 &&
      text.includes(item.name.trim()) &&
      !placed.has(item.name.trim()) &&
      ownMatch(items, projectId, item)?.id === item.id,
  )
}

/** 剧本提到、已经定好外观的主体，交给拆分步骤照用 */
export function knownSubjects(engine: Engine, text: string) {
  return [...engine.doc.elements()].flatMap((el) => {
    const kind = SUBJECT_KINDS.find((item) => item.type === el.nodeType)?.kind
    const name = el.name?.trim()
    if (!kind || kind === 'style' || !name || !text.includes(name)) return []
    const description = String(el.params?.description ?? '').trim()
    return description || subjectImages(engine, el).length ? [{ name, kind, description }] : []
  })
}

interface LastFilm {
  aspectRatio?: '9:16' | '16:9'
  look?: string
  styleImages?: string[]
  settings?: FilmSettings
}

const key = (projectId: string) => `plein:film:${projectId}`

/** 本项目上一次使用的画幅、画风和生成设置 */
export function lastFilm(projectId: string | null): LastFilm {
  if (!projectId) return {}
  try {
    return (JSON.parse(localStorage.getItem(key(projectId)) ?? 'null') as LastFilm | null) ?? {}
  } catch {
    return {}
  }
}

export function rememberFilm(
  engine: Engine,
  params: { aspectRatio?: '9:16' | '16:9'; visualStyle?: string; styleImages?: string[] },
) {
  const { projectId } = useLibrary.getState()
  if (!projectId) return
  const settings: FilmSettings = {}
  for (const stage of ['image', 'video'] as const) {
    const params = inheritedSettings(engine, stage, new Set())
    if (Object.keys(params).length) settings[stage] = params
  }
  const next: LastFilm = {
    ...lastFilm(projectId),
    ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
    ...(params.visualStyle !== undefined
      ? { look: params.visualStyle.trim() || undefined, styleImages: params.styleImages }
      : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
  }
  try {
    localStorage.setItem(key(projectId), JSON.stringify(next))
  } catch {
    // 记不住就下次重新选择
  }
}

/** 没改过名的项目和画布用片名命名，之后在首页和素材里才找得到 */
export async function nameAfterStory(text: string) {
  const title = /^#+\s*(.+)$/m
    .exec(text)?.[1]
    ?.replace(/^《(.+)》$/, '$1')
    .trim()
    .slice(0, 40)
  const { canvasId } = useCanvas.getState()
  const { projectId } = useLibrary.getState()
  if (!title || !canvasId || !projectId) return
  try {
    const [project, canvases] = await Promise.all([
      api.project(projectId),
      api.projectCanvases(projectId),
    ])
    // 只有一张画布时片名就是项目名；有多张（分集）时各自命名，项目名留给用户
    if (canvases.length < 2) {
      if (project.title !== '未命名项目') return
      cacheProject(await api.renameProject(projectId, title))
    } else {
      const canvas = canvases.find((item) => item.id === canvasId)
      if (!canvas || !/^画布 \d+$/.test(canvas.title)) return
      await cacheCanvas(await api.renameCanvas(canvasId, title))
    }
    void invalidateProjects()
  } catch {
    // 命名只是方便查找，失败不影响创作
  }
}
