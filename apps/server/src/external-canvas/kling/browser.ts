import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { BrowserContext, Page, Response } from 'playwright-core'
import { z } from 'zod'
import type { ExternalAuthAction, ExternalAuthState } from '@plein/protocol'
import { sha256 } from '../../hash'
import { graphPath, graphSchema, klingCanvasUrl, klingOrigin, klingProjects } from './graph'

/** Only surface errors we wrote. A browser exception can contain a signed URL or an entire note. */
export class KlingError extends Error {}
const login = () => new KlingError('可灵需要登录，请在专用 Chrome 窗口完成登录。')
const loginPath = '/api/user/login_status'
const home = klingOrigin + '/app/'
const loginTimeout = 10 * 60_000
const envelope = z.object({ status: z.literal(200), result: z.literal(1), data: z.unknown() })

export function isResponse(response: Response, path: string) {
  const url = new URL(response.url())
  return url.origin === klingOrigin && url.pathname === path
}

export async function readData(response: Response) {
  if (response.status() === 401 || response.status() === 403) throw login()
  const parsed = envelope.safeParse(await response.json())
  if (!parsed.success) throw new KlingError('可灵未确认操作，请检查项目权限并刷新。')
  return parsed.data.data
}

/** Read the responses the official page loads. No replay of account headers or signed requests. */
async function visit(page: Page, url: string, path: string) {
  const [res] = await Promise.all([
    page.waitForResponse(async (response) => {
      if (isResponse(response, path)) return true
      if (!isResponse(response, loginPath)) return false
      if ([401, 403].includes(response.status())) return true
      const status = z.object({ login: z.boolean() }).safeParse(await readData(response))
      return status.success && !status.data.login
    }),
    page.goto(url, { waitUntil: 'domcontentloaded' }),
  ])
  if (!isResponse(res, path)) throw login()
  return readData(res)
}

export async function openGraph(page: Page, target: string) {
  const data = await visit(
    page,
    klingCanvasUrl + '?project=' + encodeURIComponent(target),
    graphPath + 'snapshot',
  )
  const graph = graphSchema.parse(data)
  if (graph.graphId !== target || !atProject(page, target))
    throw new KlingError('可灵打开了不同的项目，已停止同步。请核对画布链接。')
  return graph
}

export function atProject(page: Page, target: string) {
  const url = new URL(page.url())
  return (
    url.origin + url.pathname === klingCanvasUrl &&
    url.searchParams.getAll('project').length === 1 &&
    url.searchParams.get('project') === target
  )
}

/** A separate Chrome profile per local data directory. Never open or copy the user's regular profile. */
export class KlingBrowser {
  private readonly profile: string
  private context?: BrowserContext
  private idle?: NodeJS.Timeout
  private pending?: Extract<ExternalAuthState, { status: 'pending' }>
  private closed = false
  private tail: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.profile = join(homedir(), '.plein', 'browser', 'kling', sha256(dataDir).slice(0, 24))
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      if (this.closed) throw new KlingError('本机服务正在关闭。')
      clearTimeout(this.idle)
      try {
        return await work()
      } catch (error) {
        if (error instanceof KlingError) throw error
        throw new KlingError('可灵画布未能完成操作，请检查网络、登录和项目链接，刷新后核对内容。')
      } finally {
        if (this.context && !this.closed) {
          const remaining = this.pending
            ? Math.max(0, Date.parse(this.pending.expiresAt) - Date.now())
            : 60_000
          this.idle = setTimeout(
            () => void this.queue(() => this.stop()).catch(() => {}),
            remaining,
          )
          this.idle.unref()
        }
      }
    })
    this.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  private async start(visible = false) {
    if (this.context && !this.context.isClosed()) return this.context
    if (!visible && !existsSync(this.profile)) throw login()
    try {
      const { chromium } = await import('playwright-core')
      await mkdir(this.profile, { recursive: true, mode: 0o700 })
      const executablePath = process.env.PLEIN_KLING_CHROME_PATH
      const context = await chromium.launchPersistentContext(this.profile, {
        ...(executablePath ? { executablePath } : { channel: 'chrome' }),
        headless: !visible,
        locale: 'zh-CN',
        acceptDownloads: false,
        serviceWorkers: 'block',
        viewport: { width: 1680, height: 1050 },
        timeout: 20_000,
      })
      context.setDefaultTimeout(20_000)
      context.on('close', () => {
        if (this.context === context) {
          this.context = undefined
          this.pending = undefined
        }
      })
      this.context = context
      return context
    } catch {
      throw new KlingError(
        '无法打开可灵专用窗口，请确认已安装 Google Chrome 且没有其他 Plein 实例占用它。',
      )
    }
  }

  private async stop() {
    const ctx = this.context
    this.context = undefined
    this.pending = undefined
    await ctx?.close().catch(() => {})
  }

  async close() {
    this.closed = true
    clearTimeout(this.idle)
    await this.stop()
    await this.tail
    await this.stop()
  }

  auth(action: ExternalAuthAction): Promise<ExternalAuthState> {
    return this.queue(async (): Promise<ExternalAuthState> => {
      if (this.pending && Date.parse(this.pending.expiresAt) <= Date.now()) await this.stop()
      if (action === 'start') {
        if (this.pending && this.context && !this.context.isClosed()) return this.pending
        await this.stop()
        const context = await this.start(true)
        const page = context.pages()[0] ?? (await context.newPage())
        await page.goto(home, { waitUntil: 'domcontentloaded' })
        this.pending = {
          status: 'pending',
          verificationUrl: home,
          browserWindow: true,
          expiresAt: new Date(Date.now() + loginTimeout).toISOString(),
        }
        return this.pending
      }
      if (this.pending && action === 'status') return this.pending
      if (!existsSync(this.profile)) return { status: 'signed-out' }
      const context = await this.start()
      const page = await context.newPage()
      try {
        const data = await visit(page, home, loginPath)
        if (!z.object({ login: z.boolean() }).parse(data).login)
          return this.pending ?? { status: 'signed-out' }
        if (this.pending) await this.stop()
        return { status: 'authenticated' }
      } finally {
        await page.close().catch(() => {})
      }
    })
  }

  withPage<T>(use: (page: Page) => Promise<T>) {
    return this.queue(async () => {
      if (this.pending) throw login()
      const context = await this.start()
      const page = await context.newPage()
      try {
        return await use(page)
      } finally {
        await page.close().catch(() => {})
      }
    })
  }

  projects() {
    return this.withPage(async (page) => {
      // Do not let the project picker enter or initialize a canvas.
      await page.route('**/canvas-graphs/join*', (route) => route.abort())
      return klingProjects(await visit(page, klingCanvasUrl, graphPath + 'list'))
    })
  }
}
