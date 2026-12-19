import { z } from 'zod'

/** 目录只属于本机项目。共享的 Project / Canvas 对象和项目包都不携带本机路径。 */
export const SetProjectDirectory = z.object({ path: z.string().min(1).max(4096) }).strict()
export interface ProjectDirectory {
  path: string | null
  syncedAt: number | null
  syncing: boolean
  error: string | null
}

export const projectDirectoryUrl = (id: string) =>
  `/api/projects/${encodeURIComponent(id)}/directory`
