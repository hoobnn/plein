import { DESKTOP_COOKIE } from '@plein/protocol/local-server'
import { join } from 'node:path'
import type { DesktopOpenNode } from '@plein/protocol'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, shell } from 'electron'
import { Activity } from './activity'
import { DataDirectories } from './data-directory'
import { chooseProjectDirectory, openProjectDirectory } from './project-directory'
import { handleDownloads, showSavedFile } from './downloads'
import { installMenu } from './menu'
import { appIconPath, DEV_WEB_URL, dataDir, isDev, serverPaths } from './paths'
import {
  initializeProfile,
  profileIdentity,
  profileWindowChrome,
  readProfile,
  readAcceptanceNamespace,
} from './profile'
import { readPrefs, writePrefs } from './prefs'
import { type ServerHandle, startServer } from './server'
import { setupUpdater } from './updater'
import { waitForWeb } from './web-ready'
import { restoreWindowState, trackWindowState } from './window-state'

/** 服务端意外退出后自动重启；这段时间内又退出就不再重启，提示用户看日志 */
const RESTART_WINDOW_MS = 60_000

let server: ServerHandle | null = null
let window: BrowserWindow | null = null
let quitting = false
let stopped = false
let migrationScheduled = false
let lastCrash = 0
let directories: DataDirectories
let updateInstallationConfirmed = () => false

const activity = new Activity(() => window, openNode)

/** 点通知时要定位的节点；页面注册好监听后再发，窗口刚新建时也不会丢 */
let pendingOpen: DesktopOpenNode | null = null
let openReady = false

/** 系统通知被点击：回到窗口，让页面打开画布并定位节点 */
function openNode(target: DesktopOpenNode) {
  pendingOpen = target
  showWindow()
  flushOpen()
}

function flushOpen() {
  if (!pendingOpen || !openReady || !window || window.isDestroyed()) return
  window.webContents.send('plein:open-node', pendingOpen)
  pendingOpen = null
}

// 开发客户端可以用自己的配置目录，与正在运行的安装版同时打开
if (isDev && process.env.PLEIN_DESKTOP_USER_DATA)
  app.setPath('userData', process.env.PLEIN_DESKTOP_USER_DATA)

const profile = readProfile(app.isPackaged, app.getAppPath())
const identity = profileIdentity(profile)
const primaryInstance = initializeProfile(
  app,
  profile,
  readAcceptanceNamespace(app.isPackaged, app.getAppPath(), profile),
)
if (!primaryInstance) app.quit()

function showWindow() {
  if (quitting) return null
  if (!window && server) window = createWindow(isDev ? DEV_WEB_URL : server.url)
  if (!window) return null
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  return window
}

app.on('second-instance', showWindow)

function createWindow(url: string) {
  const { maximized, ...bounds } = restoreWindowState()
  const win = new BrowserWindow({
    ...bounds,
    // macOS 隐藏标题栏、红绿灯浮在应用顶栏上（顶栏可拖动、双击缩放，见 styles.css 的 .app-drag），
    // 红绿灯与首页顶栏、编辑器左上角工具条垂直居中对齐。
    // 验收包和其他平台保留系统标题栏，持续显示验收身份并保留 Windows Snap 行为。
    frame: true,
    ...profileWindowChrome(profile, process.platform),
    autoHideMenuBar: false,
    title: identity.windowTitle,
    icon: appIconPath(),
    // 与网页主题的画布底色一致，避免启动时闪色
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#fafafa',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  trackWindowState(win)
  // 整页重新载入后要等页面重新注册监听
  win.webContents.on('did-navigate', () => {
    openReady = false
  })
  win.once('ready-to-show', () => {
    if (maximized) win.maximize()
    win.show()
  })
  win.on('page-title-updated', (event) => event.preventDefault())
  // 只在窗口里打开 plein 自己的页面，外部链接交给系统浏览器
  const external = (target: string) => {
    if (/^https?:/.test(target)) void shell.openExternal(target)
  }
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    external(target)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, target) => {
    // 服务端重启后端口可能变了，按当前地址判断
    if (new URL(target).origin === new URL(pageUrl()).origin) return
    e.preventDefault()
    external(target)
  })
  win.on('closed', () => {
    window = null
    openReady = false
  })
  void win.loadURL(url)
  return win
}

async function boot() {
  app.dock?.setIcon(appIconPath())
  app.setAboutPanelOptions({
    applicationName: identity.productName,
    applicationVersion: app.getVersion(),
    credits: '开源 AI 无限画布，让故事在这里展开',
    iconPath: appIconPath(),
  })
  const updater = setupUpdater(() => window, confirmUpdateInstall)
  updateInstallationConfirmed = () => updater.installationRequested
  installMenu(
    showWindow,
    updater.check
      ? () => {
          const win = showWindow()
          if (!win) return
          if (win.webContents.isLoadingMainFrame()) {
            win.webContents.once('did-finish-load', () => {
              if (!win.isDestroyed()) updater.check?.()
            })
          } else updater.check?.()
        }
      : null,
    identity.productName,
  )
  directories = new DataDirectories(
    app.getPath('userData'),
    dataDir(),
    profile === 'acceptance'
      ? '验收版使用独立数据目录'
      : process.env.PLEIN_DATA_DIR
        ? '当前目录由 PLEIN_DATA_DIR 指定'
        : undefined,
  )
  let choosing = false
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    'plein:data-directory': () => directories.status(),
    'plein:open-data-dir': async () => {
      const err = await shell.openPath((await directories.current()).path)
      if (err) throw new Error(err)
    },
    'plein:choose-project-directory': async (id) => {
      if (choosing || confirming || quitting || !window || !server)
        throw new Error('目录操作进行中')
      choosing = true
      try {
        return await chooseProjectDirectory(window, server, id)
      } finally {
        choosing = false
      }
    },
    'plein:open-project-directory': (id) => {
      if (!server || quitting) throw new Error('服务尚未就绪')
      return openProjectDirectory(server, id)
    },
    'plein:choose-data-directory': async () => {
      if (choosing || confirming || quitting || !window) throw new Error('数据目录操作进行中')
      choosing = true
      try {
        const current = await directories.status()
        if (current.fixedReason || current.pending) return current
        const picked = await dialog.showSaveDialog(window, {
          title: '创建新的 Plein 数据目录',
          message: '选择磁盘并为新数据文件夹命名。',
          defaultPath: 'Plein Data',
          nameFieldLabel: '数据文件夹名称',
          buttonLabel: '选择此位置',
          properties: ['createDirectory'],
        })
        if (picked.canceled || !picked.filePath) return current
        const next = await directories.schedule(picked.filePath)
        migrationScheduled = true
        return next
      } finally {
        choosing = false
      }
    },
    'plein:cancel-data-migration': async () => {
      if (confirming || quitting || choosing) throw new Error('数据目录操作进行中')
      choosing = true
      try {
        const next = await directories.cancel()
        migrationScheduled = false
        return next
      } finally {
        choosing = false
      }
    },
    'plein:restart-for-data-migration': async () => {
      if (confirming || quitting || choosing || !server || !migrationScheduled) return
      confirming = true
      try {
        if (activity.pending && !(await confirmQuit(activity.pending, '重启并迁移'))) return
        await stop(true)
      } finally {
        confirming = false
      }
    },
    'plein:update-state': () => updater.getState(),
    'plein:update-check': () => updater.checkForUpdates(),
    'plein:update-download': () => updater.download(),
    'plein:update-install': () => updater.install(),
    'plein:update-preferences': () => updater.getPreferences(),
    'plein:update-set-preferences': (preferences) => updater.setPreferences(preferences),
  }
  for (const [channel, handle] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args) => {
      if (
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame
      )
        throw new Error('桌面操作仅限当前主窗口')
      return handle(...args)
    })
  }
  ipcMain.handle('plein:native-edit', (event, action: unknown) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      return
    if (action === 'undo' || action === 'redo' || action === 'selectAll') event.sender[action]()
  })
  ipcMain.on('plein:open-node-ready', (event) => {
    if (!window || event.sender !== window.webContents) return
    openReady = true
    flushOpen()
  })
  ipcMain.handle('plein:show-saved-file', (event, path: unknown) => {
    if (window && event.sender === window.webContents) showSavedFile(path)
  })
  handleDownloads(
    session.defaultSession,
    () => window,
    () => server?.projectDirectories ?? [],
  )

  try {
    if ((await directories.status()).pending) await migrateBeforeStartup()
    await launchServer()
  } catch (err) {
    await fatal('Plein 无法启动', (err as Error).message)
    return
  }
  window = createWindow(pageUrl())
}

async function migrateBeforeStartup() {
  const progress = new BrowserWindow({
    title: '迁移 Plein 数据',
    width: 440,
    height: 150,
    resizable: false,
    minimizable: false,
    closable: false,
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  try {
    const notice = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="color-scheme" content="light dark"><body style="padding:12px 18px;font:15px system-ui"><strong>正在复制并校验数据…</strong><p>完成后将自动打开画布。原目录会保留。</p></body></html>`
    await progress.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(notice))
    progress.setProgressBar(2)
    for (;;) {
      try {
        await directories.migrate()
        return
      } catch (error) {
        const { response } = await dialog.showMessageBox(progress, {
          type: 'error',
          message: '数据目录迁移未完成',
          detail: (error as Error).message,
          buttons: ['重试', '取消迁移并使用原目录'],
          defaultId: 0,
          cancelId: 1,
        })
        if (response === 1) {
          await directories.cancel()
          return
        }
      }
    }
  } finally {
    progress.destroy()
  }
}

const pageUrl = () => (isDev ? DEV_WEB_URL : server!.url)

/**
 * 启动服务端并把令牌写进窗口的 Cookie。
 * 尽量沿用上次的端口（网页的本地设置按端口保存），端口被占用时换一个。
 */
async function launchServer() {
  const preferred = readPrefs().port ?? 0
  const paths = serverPaths()
  const dir = await directories.current()
  server = await startServer(paths, dir.path, preferred, dir.id).catch((err: Error) => {
    if (!preferred || isDev) throw err
    console.warn(`端口 ${preferred} 不可用，改用随机端口：${err.message}`)
    return startServer(paths, dir.path, 0, dir.id)
  })
  const port = Number(new URL(server.url).port)
  if (!isDev && port !== preferred) writePrefs({ port })
  server.onActivity((e) => activity.handle(e))
  server.onExit((code) => void crashed(code))

  const url = pageUrl()
  if (isDev) await waitForWeb(url)
  // 令牌只放在本次会话的 Cookie 里，不落盘，也不出现在地址栏
  await session.defaultSession.cookies.set({
    url,
    name: DESKTOP_COOKIE,
    value: server.token,
    httpOnly: true,
    sameSite: 'strict',
  })
}

/** 服务端意外退出：自动重启一次并重新载入页面；短时间内再次退出才报错 */
async function crashed(code: number) {
  if (quitting) return
  activity.reset()
  const now = Date.now()
  const again = now - lastCrash < RESTART_WINDOW_MS
  lastCrash = now
  console.error(`服务端意外退出（退出码 ${code}）${again ? '' : '，正在重启'}`)
  if (!again) {
    try {
      await launchServer()
      if (window && !window.isDestroyed()) void window.loadURL(pageUrl())
      return
    } catch (err) {
      console.error('服务端重启失败', err)
    }
  }
  await fatal('Plein 服务意外退出', `退出码 ${code}。可以在日志目录的 server.log 里查看原因。`)
}

/** 无法继续运行：提示并提供打开日志目录 */
async function fatal(title: string, detail: string) {
  const { response } = await dialog.showMessageBox({
    type: 'error',
    message: title,
    detail,
    buttons: ['退出', '打开日志目录'],
    defaultId: 0,
  })
  if (response === 1) await shell.openPath(join(app.getPath('userData'), 'logs'))
  app.exit(1)
}

if (primaryInstance) void app.whenReady().then(boot)

app.on('activate', showWindow)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && server) app.quit()
})

let confirming = false

// 退出前：有任务时先确认，再等服务端保存文档、关闭数据库
app.on('before-quit', (e) => {
  if (stopped || !server) return
  e.preventDefault()
  if (quitting || confirming) return
  if (activity.pending && !updateInstallationConfirmed()) {
    confirming = true
    void confirmQuit(activity.pending, '退出').then((ok) => {
      confirming = false
      if (ok) void stop()
    })
    return
  }
  void stop()
})

async function stop(relaunch = false) {
  quitting = true
  activity.reset()
  try {
    await server!.stop(migrationScheduled)
    if (relaunch) app.relaunch()
  } finally {
    stopped = true
    app.quit()
  }
}

/** 原生 quitAndInstall 会先销毁窗口，任务确认必须发生在调用它之前。 */
async function confirmUpdateInstall() {
  if (quitting || confirming) return false
  if (!activity.pending) return true
  confirming = true
  try {
    return await confirmQuit(activity.pending, '重启并安装')
  } finally {
    confirming = false
  }
}

async function confirmQuit(pending: number, action: '退出' | '重启并安装' | '重启并迁移') {
  const parent = window && !window.isDestroyed() ? window : undefined
  const options = {
    type: 'question' as const,
    message: `还有 ${pending} 个任务没有完成，现在${action}吗？`,
    detail: '已经提交给模型平台的生成会在下次打开 Plein 时继续查询结果，排队中的任务也会接着运行。',
    buttons: [action, '继续使用 Plein'],
    defaultId: 1,
    cancelId: 1,
  }
  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options)
  return response === 0
}
