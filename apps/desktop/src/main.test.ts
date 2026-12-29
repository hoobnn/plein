import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const runtime = vi.hoisted(() => ({
  pending: 2,
  confirmedInstall: false,
  dev: false,
  dirty: false,
  frame: {},
  window: null as EventEmitter | null,
  contents: null as EventEmitter | null,
  windows: 0,
  events: new Map<string, (event: { preventDefault(): void }) => void>(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  beforeInstall: null as (() => Promise<boolean>) | null,
  confirm: vi.fn(),
  discard: vi.fn(),
  focus: vi.fn(),
  start: vi.fn(),
  cookie: vi.fn(),
  web: vi.fn(),
  stop: vi.fn(),
  quit: vi.fn(),
  exit: vi.fn(),
  relaunch: vi.fn(),
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => '/Applications/Plein.app',
    getPath: () => '/tmp/plein-main-contract',
    getVersion: () => '0.4.0',
    setAboutPanelOptions: vi.fn(),
    whenReady: async () => {},
    quit: runtime.quit,
    exit: runtime.exit,
    relaunch: runtime.relaunch,
    on: (event: string, listener: (event: { preventDefault(): void }) => void) => {
      runtime.events.set(event, listener)
    },
  },
  BrowserWindow: class extends EventEmitter {
    constructor() {
      super()
      runtime.window = this
      runtime.contents = this.webContents
      runtime.windows++
    }
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      mainFrame: runtime.frame,
    })
    loadURL = async () => {}
    setProgressBar = vi.fn()
    isMinimized = () => false
    focus = runtime.focus
    show = vi.fn()
    isDestroyed = () => false
  },
  dialog: {
    showMessageBox: runtime.confirm,
    showMessageBoxSync: runtime.discard,
    showSaveDialog: async () => ({ filePath: '/target' }),
  },
  ipcMain: {
    handle: (key: string, fn: (...args: unknown[]) => unknown) => runtime.handlers.set(key, fn),
    on: vi.fn(),
  },
  nativeTheme: { shouldUseDarkColors: false },
  session: { defaultSession: { cookies: { set: runtime.cookie } } },
}))
vi.mock('./activity', () => ({
  Activity: class {
    get pending() {
      return runtime.pending
    }
    reset = vi.fn()
  },
}))
vi.mock('./paths', () => ({
  appIconPath: () => '/tmp/icon.png',
  dataDir: () => '/tmp/plein-main-contract/data',
  get isDev() {
    return runtime.dev
  },
  DEV_WEB_URL: 'http://localhost:5173',
  serverPaths: () => ({}),
}))
vi.mock('./profile', () => ({
  readProfile: () => 'production',
  profileIdentity: () => ({ productName: 'Plein', windowTitle: 'plein' }),
  initializeProfile: () => true,
  profileWindowChrome: () => ({}),
  readAcceptanceNamespace: () => undefined,
}))
vi.mock('./downloads', () => ({ handleDownloads: vi.fn(), showSavedFile: vi.fn() }))
vi.mock('./menu', () => ({ installMenu: vi.fn() }))
vi.mock('./prefs', () => ({ readPrefs: () => ({ port: 9733 }), writePrefs: vi.fn() }))
vi.mock('./web-ready', () => ({ waitForWeb: runtime.web }))
vi.mock('./data-directory', () => ({
  DataDirectories: class {
    async current() {
      return { path: '/current' }
    }
    async status() {
      return { path: '/current' }
    }
    async schedule(path: string) {
      return { pending: path }
    }
  },
}))
vi.mock('./window-state', () => ({
  restoreWindowState: () => ({ maximized: false }),
  trackWindowState: vi.fn(),
}))
vi.mock('./server', () => ({ startServer: runtime.start }))
vi.mock('./updater', () => ({
  setupUpdater: (_getWindow: unknown, beforeInstall: () => Promise<boolean>) => {
    runtime.beforeInstall = beforeInstall
    return {
      check: null,
      get installationRequested() {
        return runtime.confirmedInstall
      },
      cancelInstallation() {
        runtime.confirmedInstall = false
      },
    }
  },
}))

function emit(name: string) {
  const event = { preventDefault: vi.fn() }
  runtime.events.get(name)!(event)
  return event
}

function invoke(channel: string) {
  return runtime.handlers.get('plein:' + channel)!({
    sender: runtime.contents,
    senderFrame: runtime.frame,
  })
}

// 模拟 Electron 的事件顺序。beforeunload 拦住窗口关闭时不会触发 will-quit。
function attemptQuit() {
  const before = emit('before-quit')
  if (before.preventDefault.mock.calls.length) return before
  if (runtime.dirty && runtime.contents) {
    const event = { preventDefault: vi.fn() }
    runtime.contents.emit('will-prevent-unload', event)
    if (!event.preventDefault.mock.calls.length) return event
  }
  runtime.window?.emit('closed')
  runtime.window = null
  runtime.contents = null
  return emit('will-quit')
}

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  runtime.pending = 2
  runtime.confirmedInstall = false
  runtime.dirty = false
  runtime.dev = false
  runtime.window = null
  runtime.contents = null
  runtime.windows = 0
  runtime.events.clear()
  runtime.handlers.clear()
  runtime.beforeInstall = null
  runtime.confirm.mockResolvedValue({ response: 1 })
  runtime.discard.mockReturnValue(0)
  runtime.start.mockResolvedValue({
    url: 'http://127.0.0.1:9876',
    token: 'contract',
    stop: runtime.stop,
    onActivity: vi.fn(),
    onExit: vi.fn(),
  })
  runtime.stop.mockResolvedValue(undefined)
  runtime.quit.mockImplementation(() => attemptQuit())
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function boot() {
  await import('./main')
  await vi.waitFor(() => expect(runtime.windows).toBe(1))
}

describe('启动与激活', () => {
  it.each(['web', 'cookie'] as const)(
    '等待 %s 期间再次激活仅在就绪后创建一个主窗口',
    async (step) => {
      runtime.dev = step === 'web'
      let resume!: () => void
      runtime[step].mockReturnValueOnce(new Promise<void>((resolve) => (resume = resolve)))
      await import('./main')
      await vi.waitFor(() => expect(runtime[step]).toHaveBeenCalledOnce())
      emit('second-instance')
      emit('activate')
      expect(runtime.windows).toBe(0)
      resume()
      await vi.waitFor(() => expect(runtime.windows).toBe(1))
      emit('second-instance')
      expect(runtime.windows).toBe(1)
      expect(runtime.focus).toHaveBeenCalledOnce()
      await expect(invoke('data-directory')).resolves.toEqual({ path: '/current' })
      const old = runtime.window!
      old.emit('closed')
      emit('activate')
      expect(runtime.windows).toBe(2)
      old.emit('closed')
      await expect(invoke('data-directory')).resolves.toEqual({ path: '/current' })
    },
  )

  it('仅在上次使用的端口被占用时回退到系统分配', async () => {
    runtime.start.mockRejectedValueOnce(
      Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }),
    )
    await boot()
    expect(runtime.start.mock.calls.map((args) => args[2])).toEqual([9733, 0])
  })

  it.each([
    ['EACCES', false],
    ['EADDRINUSE', true],
  ] as const)('错误 %s、开发模式 %s 时报告启动失败，不另起服务', async (code, dev) => {
    runtime.dev = dev
    runtime.start.mockRejectedValueOnce(Object.assign(new Error('启动错误'), { code }))
    runtime.confirm.mockResolvedValueOnce({ response: 0 })
    await import('./main')
    await vi.waitFor(() => expect(runtime.exit).toHaveBeenCalledWith(1))
    expect(runtime.start).toHaveBeenCalledOnce()
    expect(runtime.windows).toBe(0)
  })
})

describe('桌面更新退出顺序', () => {
  beforeEach(boot)
  it('安装前确认取消后保留当前窗口，普通退出仍会确认未完成任务', async () => {
    await expect(runtime.beforeInstall!()).resolves.toBe(false)
    expect(runtime.confirm).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        buttons: ['重启并安装', '继续使用 Plein'],
        defaultId: 1,
        cancelId: 1,
      }),
    )
    expect(runtime.stop).not.toHaveBeenCalled()
    expect(runtime.quit).not.toHaveBeenCalled()
    const event = attemptQuit()
    await vi.waitFor(() => expect(runtime.confirm).toHaveBeenCalledTimes(2))
    expect(runtime.confirm).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ buttons: ['退出', '继续使用 Plein'], defaultId: 1, cancelId: 1 }),
    )
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(runtime.stop).not.toHaveBeenCalled()
  })

  it('确认尚未结束时不重复询问，也不启动普通退出保存链', async () => {
    let resolve!: (value: { response: number }) => void
    runtime.confirm.mockReturnValueOnce(new Promise((done) => (resolve = done)))
    const confirmation = runtime.beforeInstall!()
    await expect(runtime.beforeInstall!()).resolves.toBe(false)
    attemptQuit()
    expect(runtime.confirm).toHaveBeenCalledOnce()
    expect(runtime.stop).not.toHaveBeenCalled()
    resolve({ response: 1 })
    await expect(confirmation).resolves.toBe(false)
  })

  it('已确认的安装不再询问任务，仍等待服务端保存完成后退出', async () => {
    let saved!: () => void
    runtime.stop.mockReturnValueOnce(new Promise<void>((done) => (saved = done)))
    runtime.confirmedInstall = true
    runtime.window!.emit('closed')
    runtime.window = null
    const event = attemptQuit()
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(runtime.confirm).not.toHaveBeenCalled()
    expect(runtime.stop).toHaveBeenCalledOnce()
    expect(runtime.quit).not.toHaveBeenCalled()
    saved()
    await vi.waitFor(() => expect(runtime.quit).toHaveBeenCalledOnce())
  })

  it('原生安装先关窗时也尊重未保存页面的取消，并恢复普通任务确认', async () => {
    runtime.confirmedInstall = true
    const event = { preventDefault: vi.fn() }
    runtime.contents!.emit('will-prevent-unload', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(runtime.confirmedInstall).toBe(false)
    attemptQuit()
    await vi.waitFor(() => expect(runtime.confirm).toHaveBeenCalledOnce())
    expect(runtime.stop).not.toHaveBeenCalled()
  })

  it('本机缓存和服务端都未确认保存时，取消退出仍能使用同一窗口，保存后可再次退出', async () => {
    runtime.pending = 0
    runtime.dirty = true
    const original = runtime.window
    attemptQuit()
    expect(runtime.discard).toHaveBeenCalledWith(original, expect.objectContaining({ cancelId: 0 }))
    expect(runtime.stop).not.toHaveBeenCalled()
    expect(runtime.window).toBe(original)
    emit('activate')
    expect(runtime.focus).toHaveBeenCalledOnce()
    await expect(invoke('data-directory')).resolves.toEqual({ path: '/current' })
    runtime.dirty = false
    attemptQuit()
    expect(runtime.window).toBeNull()
    await vi.waitFor(() => expect(runtime.quit).toHaveBeenCalledOnce())
    expect(runtime.stop).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('迁移重启可被未保存页面取消，后续普通退出重新确认任务且不自动重启', async () => {
    await invoke('choose-data-directory')
    runtime.dirty = true
    runtime.confirm.mockResolvedValue({ response: 0 })
    await invoke('restart-for-data-migration')
    expect(runtime.window).not.toBeNull()
    expect(runtime.stop).not.toHaveBeenCalled()
    expect(runtime.relaunch).not.toHaveBeenCalled()
    runtime.dirty = false
    attemptQuit()
    await vi.waitFor(() => expect(runtime.stop).toHaveBeenCalledExactlyOnceWith(true))
    expect(runtime.confirm).toHaveBeenCalledTimes(2)
    expect(runtime.relaunch).not.toHaveBeenCalled()
  })

  it('明确放弃未保存改动后可以重启并迁移', async () => {
    runtime.pending = 0
    await invoke('choose-data-directory')
    runtime.dirty = true
    runtime.discard.mockReturnValueOnce(1)
    await invoke('restart-for-data-migration')
    expect(runtime.window).toBeNull()
    await vi.waitFor(() => expect(runtime.relaunch).toHaveBeenCalledOnce())
    expect(runtime.stop).toHaveBeenCalledExactlyOnceWith(true)
  })
})
