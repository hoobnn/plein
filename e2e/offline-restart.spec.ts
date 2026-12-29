import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type Browser, type Page, test } from './fixtures'
import { addNode, deselect, elements, waitEngine } from './canvas'
import { slowFile } from './slow-file'

test.use({ ownService: true })

/**
 * 服务停掉再起来：验证文档同步在服务端重启后自动重连并合并。
 *
 * 这条用例自己管服务（还要把服务杀掉再起），所以单独成文件：
 * worker 作用域的开关只能按文件切换，不能在 describe 分组里改。
 * 断线但服务还活着的场景在 `offline.spec.ts` 里，用 WebSocket 拦截实现。
 */

/** 画布上的节点数 */
const nodeCount = async (page: Page) =>
  (await elements(page)).filter((e) => e.kind === 'node').length

const syncStatus = (page: Page) => page.getByTestId('sync-status')

/** 不带缓存的新页面打开画布，读出服务端那边的节点数 */
async function serverNodes(browser: Browser, url: string) {
  const fresh = await browser.newContext()
  try {
    const page = await fresh.newPage()
    await page.goto(url)
    await waitEngine(page)
    await expect(syncStatus(page)).toHaveAttribute('data-sync', 'connected')
    return await nodeCount(page)
  } finally {
    await fresh.close()
  }
}

// 首次由服务自身分配空闲端口；崩溃后复用它，保证原页面能重连。
let port = 0
let base = ''
let dataDir = ''
let server: ChildProcess | null = null

const start = async () => {
  const root = join(import.meta.dirname, '..')
  const child = spawn(
    join(root, 'apps/server/node_modules/.bin/tsx'),
    [join(root, 'apps/server/src/main.ts')],
    {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PLEIN_PORT: String(port),
        PLEIN_HOST: '127.0.0.1',
        PLEIN_AUTH: 'none',
        PLEIN_MCP: '0',
        PLEIN_DATA_DIR: dataDir,
        PLEIN_WEB_DIST: process.env.PLEIN_E2E_DIST ?? join(root, 'apps/web/dist-e2e'),
        PLEIN_MOCK_PROVIDER: '1',
        PLEIN_AGENT: '0',
      },
    },
  )
  server = child
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  base = await new Promise<string>((resolve, reject) => {
    let output = ''
    let errors = ''
    const finish = (url?: string, error?: Error) => {
      clearTimeout(timer)
      child.stdout?.off('data', read)
      child.off('error', failed)
      child.off('exit', exited)
      if (error) reject(error)
      else resolve(url!)
    }
    const read = (chunk: string) => {
      output = (output + chunk.toString()).slice(-8192)
      const match = /plein 已启动：(http:\/\/[^\s]+)/.exec(output)
      if (match) finish(match[1])
    }
    const failed = (error: Error) => finish(undefined, error)
    const exited = (code: number | null) =>
      failed(new Error(`重启测试服务提前退出 (${code}): ${errors}`))
    const timer = setTimeout(() => failed(new Error(`重启测试服务启动超时: ${errors}`)), 60_000)
    child.stdout?.on('data', read)
    child.stderr?.on('data', (chunk: string) => {
      errors = (errors + chunk.toString()).slice(-8192)
    })
    child.once('error', failed)
    child.once('exit', exited)
  })
  const reportedPort = Number(new URL(base).port)
  if (port && port !== reportedPort) throw new Error('重启后的服务没有复用原端口')
  port = reportedPort
  await expect
    .poll(
      () =>
        fetch(`${base}/api/health`).then(
          (r) => r.ok,
          () => false,
        ),
      { timeout: 60_000 },
    )
    .toBe(true)
}

/** 直接杀掉整个进程组，模拟服务崩溃 */
const kill = async () => {
  if (!server?.pid) return
  const child = server
  server = null
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((done) => child.once('exit', done))
  process.kill(-child.pid!, 'SIGKILL')
  await exited
}

test.beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'plein-e2e-restart-'))
  await start()
})
test.afterAll(async () => {
  await kill()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test(
  '服务停掉期间继续编辑，重启后自动重连并合并',
  { tag: '@core' },
  async ({ page, context, browser }) => {
    await page.goto(`${base}/`)
    await page.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(page).toHaveURL(/#\/c\//)
    await waitEngine(page)
    await page.getByRole('button', { name: '画布', exact: true }).click()
    await page.waitForFunction(() => {
      const at = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
      return at?.tagName === 'CANVAS' || !!at?.closest('[aria-label="选择创作起点"]')
    })
    const url = page.url()
    await expect(syncStatus(page)).toHaveAttribute('data-sync', 'connected')
    await addNode(page, '文本', { x: 400, y: 450 })
    // 新节点的编辑面板抢到焦点时，单次 Esc 只收焦点；确认取消选中，面板才不会盖住后面双击的空白处
    await deselect(page)
    await expect.poll(() => nodeCount(page)).toBe(1)
    // 等服务端攒批写库（50ms）
    await page.waitForTimeout(500)

    await kill()
    await expect(syncStatus(page)).toHaveAttribute('data-sync', 'disconnected')
    await addNode(page, '文本', { x: 900, y: 450 })
    // 新节点的编辑面板抢到焦点时，单次 Esc 只收焦点；确认取消选中，面板才不会盖住后面双击的空白处
    await deselect(page)
    await expect.poll(() => nodeCount(page)).toBe(2)
    // 入口由服务托管：服务停着时新开页面打不开
    const other = await context.newPage()
    await expect(other.goto(url)).rejects.toThrow()
    await other.close()

    await start()
    await expect(syncStatus(page)).toHaveAttribute('data-sync', 'connected', { timeout: 60_000 })
    await expect.poll(() => serverNodes(browser, url)).toBe(2)
  },
)

test(
  '整库恢复后原标签页只能下载旧稿，同一浏览器重开不会把旧编辑同步回去',
  { tag: '@core' },
  async ({ page, context, browser, request }) => {
    const created = await request.post(`${base}/api/canvases`, {
      data: { title: '重启时恢复备份' },
    })
    expect(created.ok()).toBe(true)
    const { id } = await created.json()
    const url = `${base}/#/c/${id}`
    await page.goto(url)
    await waitEngine(page)
    await expect(syncStatus(page)).toHaveAttribute('data-sync', 'connected')
    const write = async (name: string, x: number) => {
      await page.evaluate(
        ({ name, x }) =>
          window.__plein.addNode({
            name,
            type: 'plein/text',
            x,
            y: 100,
            params: { text: name },
          }),
        { name, x },
      )
      await page.waitForFunction(() => !window.__plein.unsaved())
    }
    await write('备份内', 100)
    await expect.poll(() => serverNodes(browser, url)).toBe(1)
    const backup = await request.post(`${base}/api/maintenance/backups`, { data: {} })
    expect(backup.ok()).toBe(true)
    const snapshot = await backup.json()
    await write('备份后', 400)
    await expect.poll(() => serverNodes(browser, url)).toBe(2)
    const restore = await request.post(`${base}/api/maintenance/backups/${snapshot.id}/restore`, {
      data: {},
    })
    expect(restore.ok()).toBe(true)
    await kill()
    await expect(syncStatus(page)).toHaveAttribute('data-sync', 'disconnected')
    await write('离线时', 700)
    await start()
    await expect(syncStatus(page)).toHaveAttribute('data-sync', 'restored', { timeout: 60_000 })
    expect(await nodeCount(page)).toBe(3)
    expect(
      await page.evaluate(
        async (id) => (await fetch('/api/canvases/' + id, { method: 'DELETE' })).status,
        id,
      ),
    ).toBe(409)

    const reopened = await context.newPage()
    await reopened.goto(url)
    await waitEngine(reopened)
    await expect(syncStatus(reopened)).toHaveAttribute('data-sync', 'connected')
    expect((await elements(reopened)).filter((e) => e.kind === 'node').map((e) => e.name)).toEqual([
      '备份内',
    ])
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '下载旧稿', exact: true }).click()
    const stream = await (await download).createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk)
    const draft = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    expect(draft.canvasId).toBe(id)
    expect(
      Object.values<{ name: string }>(draft.elements)
        .map((e) => e.name)
        .sort(),
    ).toEqual(['备份内', '备份后', '离线时'].sort())
    await expect.poll(() => serverNodes(browser, url)).toBe(1)
  },
)

// 服务要杀掉再起，单条本来就慢
slowFile(test)
