import type { RunActivity } from './desktop'

/** 本地开发的 HTTP 入口；安装包通过 ready 消息取得实际分配的端口。 */
export const DEFAULT_SERVER_PORT = 8787
export const DESKTOP_COOKIE = 'plein_desktop'
export const DATA_DIRECTORY_MARKER = '.plein-data-id'
/** 用户选择的项目目录内，只有这个子目录由 Plein 管理。 */
export const PROJECT_DIRECTORY_FOLDER = 'Plein'

export interface DesktopProjectDirectory {
  projectId: string
  path: string
  canvasIds: string[]
}

export type DesktopServerEvent =
  | { type: 'ready'; port: number; url: string }
  | { type: 'error'; message: string; code?: string }
  | { type: 'activity'; activity: RunActivity }
  | { type: 'project-directories'; directories: DesktopProjectDirectory[] }

export type DesktopServerCommand = { type: 'shutdown' }
