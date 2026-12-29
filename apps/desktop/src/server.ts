import type {
  DesktopProjectDirectory,
  DesktopServerCommand,
  DesktopServerEvent,
} from '@plein/protocol/local-server'
import { randomBytes } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { app, type UtilityProcess, utilityProcess } from 'electron'
import type { RunActivity } from '@plein/protocol'
import { isDev, type ServerPaths } from './paths'
import { serverEnvironment } from './server-env'

export interface ServerHandle {
  /** 服务端实际地址 */
  url: string
  /** 本次启动的令牌，写进窗口 Cookie 后才能访问服务端 */
  token: string
  readonly projectDirectories: DesktopProjectDirectory[]
  /** 迁移前等待维护和数据库关闭完成，普通退出沿用超时保护。 */
  stop(waitForWrites?: boolean): Promise<void>
  /** 服务端意外退出时回调 */
  onExit(fn: (code: number) => void): void
  /** 任务动态 */
  onActivity(fn: (activity: RunActivity) => void): void
}

/**
 * 在 utilityProcess 里启动 apps/server，等它报告实际端口。
 * port 为 0 时由系统分配；开发模式固定用 Vite 代理的端口。
 */
export function startServer(
  paths: ServerPaths,
  dataDir: string,
  port = 0,
  dataId?: string,
): Promise<ServerHandle> {
  const token = randomBytes(32).toString('hex')
  const env = serverEnvironment(paths, {
    packaged: app.isPackaged,
    development: isDev,
    port,
    dataDir,
    dataId,
    token,
    inherited: process.env,
  })

  const child: UtilityProcess = utilityProcess.fork(paths.entry, [], {
    cwd: paths.cwd,
    env,
    serviceName: 'plein-server',
    stdio: 'pipe',
  })

  // 目录创建、打开文件或后续写入都可能失败。日志不可用时仍保留控制台输出。
  let log: ReturnType<typeof createWriteStream> | undefined
  const logError = (error: unknown) => {
    log = undefined
    console.warn('无法写入 server.log，服务端日志仅输出到控制台', error)
  }
  try {
    const logDir = join(app.getPath('userData'), 'logs')
    mkdirSync(logDir, { recursive: true })
    log = createWriteStream(join(logDir, 'server.log'), { flags: 'a' })
    log.on('error', logError)
  } catch (error) {
    logError(error)
  }
  child.stdout?.on('data', (d: Buffer) => {
    process.stdout.write(d)
    log?.write(d)
  })
  child.stderr?.on('data', (d: Buffer) => {
    process.stderr.write(d)
    log?.write(d)
  })

  let exited = false
  const exitListeners: Array<(code: number) => void> = []
  const exit = new Promise<number>((resolve) => {
    child.once('exit', (code) => {
      exited = true
      log?.end()
      log = undefined
      resolve(code)
      for (const fn of exitListeners) fn(code)
    })
  })

  let projectDirectories: DesktopProjectDirectory[] = []
  const activityListeners: Array<(activity: RunActivity) => void> = []
  return new Promise((resolve, reject) => {
    let startupError: Error | undefined
    child.on('message', (msg: DesktopServerEvent) => {
      if (msg.type === 'project-directories') {
        projectDirectories = msg.directories
        return
      }
      if (msg.type === 'activity') {
        for (const fn of activityListeners) fn(msg.activity)
        return
      }
      if (msg.type === 'error') {
        startupError ??= Object.assign(new Error(msg.message), { code: msg.code })
        return
      }
      if (msg.type !== 'ready') return
      resolve({
        url: msg.url,
        get projectDirectories() {
          return projectDirectories
        },
        token,
        async stop(waitForWrites = false) {
          if (exited) return
          child.postMessage({ type: 'shutdown' } satisfies DesktopServerCommand)
          const timer = waitForWrites ? undefined : setTimeout(() => child.kill(), 5000)
          await exit
          clearTimeout(timer)
        },
        onExit(fn) {
          exitListeners.push(fn)
        },
        onActivity(fn) {
          activityListeners.push(fn)
        },
      })
    })
    // 等本次启动的子进程退出后，主进程才能换端口重试。
    void exit.then((code) =>
      reject(startupError ?? new Error(`服务端启动失败（退出码 ${code}），详见 server.log`)),
    )
  })
}
