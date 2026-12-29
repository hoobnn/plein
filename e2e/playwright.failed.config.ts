import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import base from './playwright.config'
import { lastRun, outputPath } from './run-scope'

// Playwright 先读失败清单，再清理本轮输出目录并在结束时写新清单。
// 只在配置进程准备一次，不能让 worker 或并发重跑修改上一轮的结果。
if (
  process.argv.includes('--last-failed') &&
  !process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE &&
  !process.argv.some((arg) => arg.startsWith('--last-failed-file'))
) {
  const previous = lastRun('main')
  if (!previous) throw new Error('没有找到主套件的运行记录，请先运行 pnpm e2e')
  if (!previous.failures) {
    if (!previous.passed)
      throw new Error('上一轮主套件异常退出且未记录失败用例，请重新运行 pnpm e2e')
    console.log('上一轮主套件没有失败用例，无需重跑')
    process.exit(0)
  }
  if (process.argv.includes('--list')) process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE = previous.file
  else {
    const directory = outputPath('main')
    mkdirSync(directory, { recursive: true })
    const file = join(directory, '.last-run.json')
    writeFileSync(file, previous.contents)
    process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE = file
  }
}

export default base
