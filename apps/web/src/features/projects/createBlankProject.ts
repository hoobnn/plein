import type { Project } from '@plein/protocol'
import { api } from '../../api/client'
import { invalidateProjects, queryClient, queryKeys } from '../../api/query'
import { queueStartNode } from '../../canvas/startQueue'

/** 首页和首次引导统一创建空白画布。仅用户点选具体工具时登记一个待放置节点。 */
export async function createBlankProject(start?: string) {
  const project = await api.createProject()
  const { lastCanvasId } = project
  if (!lastCanvasId) throw new Error('项目已创建，但没有画布')
  if (start) queueStartNode(lastCanvasId, start)
  queryClient.setQueryData<Project[]>(queryKeys.projects, (items) => [
    project,
    ...(items ?? []).filter((item) => item.id !== project.id),
  ])
  void invalidateProjects()
  return { ...project, lastCanvasId }
}
