import { realpathSync, statSync } from 'node:fs'
import type { DesktopProjectDirectory } from '@plein/protocol/local-server'
import { basename, dirname, join } from 'node:path'
import type { DesktopSaved } from '@plein/protocol'
import { type BrowserWindow, type Session, shell } from 'electron'
import { readPrefs, writePrefs } from './prefs'

/** 本次运行中保存过的文件；“在访达中显示”只接受这些路径 */
const saved = new Set<string>()

function downloadDirectory(dirs: DesktopProjectDirectory[], url: string, page?: string) {
  const project = /\/api\/projects\/([\w-]+)\/package(?:[?#]|$)/.exec(url)?.[1]
  const route = /#\/(c|p)\/([\w-]+)\/?(?:\?|$)/.exec(page ?? '')
  const id = project ?? route?.[2]
  if (!id) return
  const dir = dirs.find((d) =>
    project || route?.[1] === 'p' ? d.projectId === id : d.canvasIds.includes(id),
  )?.path
  if (!dir) return
  try {
    if (realpathSync(dir) === dir && statSync(dir).isDirectory()) return dir
  } catch {
    // 外置设备已断开，使用通用的上次位置。
  }
}

/**
 * 页面里的下载（素材原文件、导出的成片）走系统“另存为”对话框：
 * 优先用项目目录，未设置时默认放在上次选的目录，保存结束后告诉页面，页面再提供“在访达中显示”。
 */
export function handleDownloads(
  session: Session,
  window: () => BrowserWindow | null,
  directories: () => DesktopProjectDirectory[],
) {
  session.on('will-download', (_event, item) => {
    const name = item.getFilename()
    const dirs = directories()
    const win = window()
    const project = dirs.length
      ? downloadDirectory(
          dirs,
          item.getURL(),
          win && !win.isDestroyed() ? win.webContents.getURL() : undefined,
        )
      : undefined
    const dir = project ?? readPrefs().saveDir
    item.setSaveDialogOptions({
      title: '另存为',
      defaultPath: dir ? join(dir, name) : name,
    })
    item.once('done', (_e, state) => {
      const path = item.getSavePath()
      const result: DesktopSaved = { name, state }
      if (state === 'completed' && path) {
        saved.add(path)
        result.name = basename(path)
        result.savePath = path
        if (!project) writePrefs({ saveDir: dirname(path) })
      }
      const win = window()
      if (win && !win.isDestroyed()) win.webContents.send('plein:saved', result)
    })
  })
}

export function showSavedFile(path: unknown) {
  if (typeof path === 'string' && saved.has(path)) shell.showItemInFolder(path)
}
