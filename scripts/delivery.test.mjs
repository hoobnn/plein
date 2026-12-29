import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')
const read = (name) => readFileSync(join(root, name), 'utf8')

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'plein-delivery-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

await test('发版草稿和更新索引只在版本标签推送时写入，手动签名只能选择分支', () => {
  const source = read('.github/workflows/release.yml')
  const pushTag = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')"
  assert.equal(source.match(/- name: Create draft release\s+if: (.*)/)?.[1], pushTag)
  assert.equal(source.match(/\n  update-feed:\n[^]*?\n    if: (.*)/)?.[1], pushTag)
  // 被调用的工作流按 v* 标签 + sign 判断是否发布，因此只拦草稿或索引不足以隔离试跑。
  assert.equal(
    source.match(/^      sign: \$\{\{ (.*) \}\}$/m)?.[1],
    "github.event_name == 'push' || (github.ref_type == 'branch' && inputs.sign)",
  )
})

await test('Docker 运行层包含动画字幕和动态合成的工具，构建用户校验三个可执行文件', () => {
  const runtime = read('Dockerfile').split('\nFROM ').at(-1)
  const install = runtime.match(/apt-get install (.*)/)?.[1].split(/\s+/)
  assert.ok(install.includes('ffmpeg'))
  assert.ok(install.includes('chromium-headless-shell'))
  const checks = runtime.slice(runtime.indexOf('USER node'))
  for (const [variable, command] of [
    ['PLEIN_FFMPEG_PATH', 'ffmpeg'],
    ['PLEIN_FFPROBE_PATH', 'ffprobe'],
    ['PLEIN_HYPERFRAMES_CHROME_PATH', 'chromium-headless-shell'],
  ]) {
    assert.ok(runtime.includes(`${variable}=/usr/bin/${command}`))
    assert.ok(checks.includes(`test -x "$${variable}"`))
  }
})

await test('Docker 上下文排除桌面构建缓存、包、测试结果和前端临时构建', () => {
  const ignored = new Set(read('.dockerignore').split('\n'))
  for (const name of [
    'apps/desktop/.ffmpeg-build',
    'apps/desktop/stage',
    'apps/desktop/release',
    'apps/desktop/release-acceptance',
    '**/dist-e2e',
    '**/test-results',
    '**/playwright-report',
    '**/node_modules',
    '**/dist',
  ])
    assert.ok(ignored.has(name), name)
})

await test('性能构建与 E2E 产物隔离，A→B→A 和损坏的任意资源必须重建', (t) => {
  assert.match(JSON.parse(read('package.json')).scripts.perf, /--outDir test-results\/perf-web/)
  assert.match(read('e2e/perf/compare.ts'), /'--outDir', 'test-results\/perf-web'/)
  assert.match(read('e2e/perf/bench.ts'), /'apps\/web\/test-results\/perf-web'/)
  const dir = temporary(t)
  const web = join(dir, 'apps/web')
  const dist = join(web, 'dist-e2e')
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(web, { recursive: true })
  const script = join(dir, 'scripts/build-e2e-web.mjs')
  copyFileSync(join(root, 'scripts/build-e2e-web.mjs'), script)
  // 模拟 Vite 生成 HTML 和一个 JS 分块，缓存读写和进程启动使用真实脚本。
  const pnpm = join(dir, 'pnpm')
  writeFileSync(
    pnpm,
    `#!/usr/bin/env node
const fs = require('node:fs')
const out = 'apps/web/dist-e2e'
fs.mkdirSync(out + '/assets', { recursive: true })
fs.copyFileSync('apps/web/index.html', out + '/index.html')
fs.writeFileSync(out + '/assets/app.js', 'real')
`,
    { mode: 0o755 },
  )
  const env = { ...process.env, PATH: dir + delimiter + process.env.PATH, PLEIN_E2E_BUILD: '1' }
  const build = (...args) =>
    execFileSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: 'utf8' })
  const source = join(web, 'index.html')
  const index = join(dist, 'index.html')
  const asset = join(dist, 'assets/app.js')
  writeFileSync(source, 'A')
  assert.match(build(), /重新构建/)
  assert.match(build(), /复用/)
  writeFileSync(source, 'B')
  execFileSync(pnpm, [], { cwd: dir, env })
  assert.equal(readFileSync(index, 'utf8'), 'B')
  writeFileSync(source, 'A')
  assert.match(build(), /重新构建/)
  assert.equal(readFileSync(index, 'utf8'), 'A')
  writeFileSync(asset, 'fake')
  assert.match(build(), /重新构建/)
  assert.equal(readFileSync(asset, 'utf8'), 'real')
  rmSync(asset)
  assert.match(build(), /重新构建/)
  assert.match(build('--force'), /强制重建/)
  assert.match(build(), /复用/)
})

await test('Playwright 用例时长包括全部重试，单次峰值与墙钟时长单列', (t) => {
  const file = join(temporary(t), 'report.json')
  const spec = (title, status, ...durations) => ({
    title,
    tests: [{ status, results: durations.map((duration) => ({ duration })) }],
  })
  writeFileSync(
    file,
    JSON.stringify({
      stats: { duration: 11000 },
      suites: [
        {
          file: 'a.ts',
          suites: [
            {
              specs: [
                spec('重试通过', 'flaky', 10000, 3000),
                spec('失败', 'unexpected', 1000, 4000),
                spec('跳过', 'skipped'),
                spec('正常', 'expected', 1000),
              ],
            },
          ],
        },
      ],
    }),
  )
  const output = execFileSync(process.execPath, [join(root, 'scripts/e2e-timing.mjs'), file], {
    encoding: 'utf8',
  })
  assert.match(output, /用例耗时合计：19\.0s/)
  assert.match(output, /其中重试耗时：7\.0s/)
  assert.match(output, /报告总时长：11\.0s/)
  assert.match(output, /19\.0s  a\.ts/)
  assert.match(output, /13\.0s  最慢单次 10\.0s，重试 3\.0s  a\.ts :: 重试通过/)
  assert.match(output, /0\.0s  最慢单次 0\.0s，重试 0\.0s  a\.ts :: 跳过/)
  assert.match(output, /失败 1 条/)
})
