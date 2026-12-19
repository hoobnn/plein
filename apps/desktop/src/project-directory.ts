import { lstat, realpath } from 'node:fs/promises'
import { projectDirectoryUrl, type ProjectDirectory } from '@plein/protocol'
import { DESKTOP_COOKIE } from '@plein/protocol/local-server'
import { type BrowserWindow, dialog, shell } from 'electron'
import type { ServerHandle } from './server'

function projectId(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value))
    throw new Error('项目标识无效')
  return value
}

/** 只把系统选择器的结果传给本机服务。主进程从不接受渲染端传入的文件路径。 */
export async function chooseProjectDirectory(
  window: BrowserWindow,
  server: ServerHandle,
  value: unknown,
) {
  const id = projectId(value)
  const picked = await dialog.showOpenDialog(window, {
    title: '选择项目目录',
    buttonLabel: '选择此目录',
    defaultPath: server.projectDirectories.find((d) => d.projectId === id)?.path,
    properties: ['openDirectory', 'createDirectory'],
  })
  const path = picked.filePaths[0]
  if (picked.canceled || !path) return null
  const response = await fetch(new URL(projectDirectoryUrl(id), server.url), {
    method: 'PUT',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Cookie: DESKTOP_COOKIE + '=' + server.token,
      'X-Plein-Directory': server.token,
    },
    body: JSON.stringify({ path }),
  })
  if (!response.ok) {
    const result = (await response.json()) as { message?: string }
    throw new Error(result.message || '未能设置项目目录')
  }
  return (await response.json()) as ProjectDirectory
}

export async function openProjectDirectory(server: ServerHandle, value: unknown) {
  const id = projectId(value)
  const path = server.projectDirectories.find((d) => d.projectId === id)?.path
  if (
    !path ||
    (await realpath(path).catch(() => null)) !== path ||
    !(await lstat(path).catch(() => null))?.isDirectory()
  )
    throw new Error('项目目录不可用，请重新连接并同步。')
  const err = await shell.openPath(path)
  if (err) throw new Error(err)
}
