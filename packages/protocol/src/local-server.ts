import type { RunActivity } from './desktop'

/** 本地开发的 HTTP 入口；安装包通过 ready 消息取得实际分配的端口。 */
export const DEFAULT_SERVER_PORT = 8787
export const DESKTOP_COOKIE = 'plein_desktop'
export const DATA_DIRECTORY_MARKER = '.plein-data-id'

export interface DesktopProjectDirectory {
  projectId: string
  path: string
  canvasIds: string[]
}

export type DesktopServerEvent =
  | { type: 'ready'; port: number; url: string }
  | { type: 'error'; message: string }
  | { type: 'activity'; activity: RunActivity }
  | { type: 'project-directories'; directories: DesktopProjectDirectory[] }

export type DesktopServerCommand = { type: 'shutdown' }
