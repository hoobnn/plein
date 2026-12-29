import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')
const cli = createRequire(import.meta.url).resolve('@playwright/test/cli')

/** 不启动浏览器，只在临时项目跑纯断言和 HTTP request fixture。 */
function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'plein-playwright-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const e2e = join(dir, 'e2e')
  mkdirSync(e2e)
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
  for (const file of [
    'playwright.config.ts',
    'playwright.creation.config.ts',
    'playwright.auth.config.ts',
    'playwright.failed.config.ts',
    'development.ts',
    'worker-server.ts',
    'server-lifecycle.ts',
    'run-scope.ts',
  ])
    copyFileSync(join(import.meta.dirname, file), join(e2e, file))
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(PLEIN_|PLAYWRIGHT_|TEST_WORKER_INDEX|TEST_PARALLEL_INDEX|CI$)/.test(key)) delete env[key]
  }
  function run(config, extra = {}, args = []) {
    const result = spawnSync(
      process.execPath,
      [
        cli,
        'test',
        '-c',
        'e2e/playwright' + config + '.config.ts',
        '--workers=1',
        '--reporter=list',
        ...args,
      ],
      {
        cwd: dir,
        env: { ...env, PLEIN_E2E_DATA_ROOT: dir, ...extra },
        timeout: 60_000,
        encoding: 'utf8',
      },
    )
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return { status: result.status, output: result.stdout + result.stderr }
  }
  return { dir, e2e, run }
}

await test('跨进程只重跑上一轮失败项，忽略其他套件与写到一半的记录', (t) => {
  const { dir, e2e, run } = project(t)
  const failed = (args = []) => run('.failed', {}, ['--last-failed', ...args])
  writeFileSync(
    join(e2e, 'example.spec.ts'),
    `
    import { test, expect } from '@playwright/test'
    test('first-passes', () => expect(1).toBe(1))
    test('second-retry', () => expect(process.env.PLEIN_FIRST).toBeUndefined())
  `,
  )
  const missing = failed()
  assert.equal(missing.status, 1, missing.output)
  assert.match(missing.output, /没有找到主套件/)
  const initial = run('', { PLEIN_FIRST: '1' })
  assert.equal(initial.status, 1, initial.output)
  assert.match(initial.output, /1 passed/)
  const results = join(dir, 'test-results')
  const [previous] = readdirSync(results)
  const original = join(results, previous, '.last-run.json')
  const contents = readFileSync(original, 'utf8')
  assert.equal(JSON.parse(contents).failedTests.length, 1)
  for (const [other, value] of [
    [previous.replace('-main-', '-auth-'), '{"status":"passed","failedTests":[]}'],
    [previous + '-pending', '{"status":"failed"'],
  ]) {
    mkdirSync(join(results, other))
    writeFileSync(join(results, other, '.last-run.json'), value)
  }
  const listed = failed(['--list'])
  assert.equal(listed.status, 0, listed.output)
  assert.match(listed.output, /second-retry/)
  assert.doesNotMatch(listed.output, /first-passes/)
  const retried = failed()
  assert.equal(retried.status, 0, retried.output)
  assert.match(retried.output, /1 passed/)
  assert.doesNotMatch(retried.output, /first-passes/)
  assert.equal(readFileSync(original, 'utf8'), contents)
  const complete = failed()
  assert.equal(complete.status, 0, complete.output)
  assert.match(complete.output, /没有失败用例/)
  writeFileSync(original, '{"status":"failed","failedTests":[]}')
  const broken = failed()
  assert.equal(broken.status, 1, broken.output)
  assert.match(broken.output, /异常退出/)
})

await test('开发态真实 Vite 代理独立后端，创作访问开发页面，认证项目各自使用密码模式和空库', (t) => {
  const { dir, e2e, run } = project(t)
  const web = join(dir, 'apps/web')
  mkdirSync(web, { recursive: true })
  writeFileSync(
    join(web, 'index.html'),
    '<html><script type="module" src="/main.js"></script></html>',
  )
  writeFileSync(join(web, 'main.js'), 'import React from "react"; console.log(React.version)')
  copyFileSync(join(root, 'apps/web/vite.config.ts'), join(web, 'vite.config.ts'))
  symlinkSync(join(root, 'apps/web/node_modules'), join(web, 'node_modules'), 'dir')
  // 用生产同源的 session 接口检查 Vite 代理。后端和前端的缓存均归临时项目所有。
  symlinkSync(join(root, 'apps/server'), join(dir, 'apps/server'), 'dir')
  for (const [filename, name, auth] of [
    ['creation-end-to-end.spec.ts', 'creation', false],
    ['auth-lifecycle.auth.ts', 'auth-lifecycle', true],
    ['auth-overlays.auth.ts', 'auth-other', true],
  ]) {
    writeFileSync(
      join(e2e, filename),
      String.raw`
      import { test, expect } from '@playwright/test'
      test('${name}', async ({ request, baseURL }) => {
        expect(await (await request.get('/')).text()).toContain('/@vite/client')
        const entry = await (await request.get('/main.js')).text()
        const dependency = entry.match(/["']([^"']*\/react\.js[^"']*)["']/)?.[1]
        expect(dependency, entry).toBeTruthy()
        expect((await request.get(dependency!)).ok()).toBe(true)
        const session = async () => (await request.get('/api/session')).json()
        expect(await session()).toMatchObject({ authRequired: ${auth}, needsSetup: ${auth} })
        if (!${auth}) return
        const headers = { origin: baseURL! }
        const owner = { name: 'Owner', email: 'owner@example.test', password: 'test-owner-local' }
        expect((await request.post('/api/auth/sign-up/email', { headers, data: owner })).ok()).toBe(true)
        expect(await session()).toMatchObject({ needsSetup: false, principal: { role: 'owner' } })
        expect((await request.post('/api/auth/sign-out', { headers, data: {} })).ok()).toBe(true)
        expect(await session()).toMatchObject({ needsSetup: false, principal: null })
      })
    `,
    )
  }
  const creation = run('.creation', { PLEIN_MCP: '0', PLEIN_FLOW_DEV: '1' })
  assert.equal(creation.status, 0, creation.output)
  assert.match(creation.output, /1 passed/)
  const auth = run('.auth', { PLEIN_E2E_AUTH_DEV: '1' })
  assert.equal(auth.status, 0, auth.output)
  assert.match(auth.output, /2 passed/)
  assert.deepEqual(
    readdirSync(dir).filter((file) => file.startsWith('plein-e2e-')),
    [],
  )
})
