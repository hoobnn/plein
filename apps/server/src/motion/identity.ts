import { sha256 } from '../hash'
import { MOTION_TEMPLATE_VERSION, CAPTION_TEMPLATE_VERSION } from '@plein/nodes'
import type { MotionRendererStatus } from '@plein/protocol'
import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { MotionError } from './process'
import { GSAP_VERSION, FONT_VERSION, HYPERFRAMES_VERSION } from './runtime'

// worker 的工作目录及 PATH 都独立。相对路径、目录和不可执行的普通文件均不可用。
function executable(file?: string): boolean {
  if (!file || !isAbsolute(file)) return false
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** 只发现宿主浏览器，不向worker继承用户HOME或凭据。显式路径优先。 */
export function motionChromePath(): string | undefined {
  const configured = process.env.PLEIN_HYPERFRAMES_CHROME_PATH
  if (configured) return configured
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium-headless-shell',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ]
  const cache = join(homedir(), '.cache/puppeteer')
  for (const family of ['chrome', 'chrome-headless-shell']) {
    const dir = join(cache, family)
    let builds: string[]
    try {
      builds = readdirSync(dir)
    } catch {
      continue
    }
    for (const build of builds.sort().reverse()) {
      const base = join(dir, build)
      for (const suffix of [
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-linux64/chrome',
        'chrome-headless-shell-mac-arm64/chrome-headless-shell',
        'chrome-headless-shell-linux64/chrome-headless-shell',
      ])
        candidates.push(join(base, suffix))
    }
  }
  return candidates.find(executable)
}

interface MotionTools {
  chromePath?: string
  ffmpeg: string
  ffprobe: string
}

/** UI 预检和两种实际导出按相同的 worker 输入检查，不会启动浏览器或暴露主机路径。 */
export function motionRendererStatus(tools: MotionTools): MotionRendererStatus {
  if (!executable(tools.chromePath))
    return {
      ready: false,
      missing: 'chrome',
      message:
        '服务器找不到可执行的 Chrome。请安装 Chrome 或 Chromium，将 PLEIN_HYPERFRAMES_CHROME_PATH 设为其绝对路径，再重启服务。',
    }
  for (const missing of ['ffmpeg', 'ffprobe'] as const) {
    if (!executable(tools[missing]))
      return {
        ready: false,
        missing,
        message: `服务器找不到可执行的 ${missing}。请安装 FFmpeg，将 PLEIN_${missing.toUpperCase()}_PATH 设为对应程序的绝对路径，再重启服务。`,
      }
  }
  return { ready: true }
}

export function requireMotionRenderer(tools: MotionTools) {
  const status = motionRendererStatus(tools)
  if (!status.ready) throw new MotionError('motion_runtime_unavailable', status.message)
}

export function motionRendererIdentity(
  tools: { ffmpeg: string; ffprobe: string },
  chrome?: string,
): string {
  const file = (path: string | undefined) => {
    if (!path) return null
    try {
      const info = statSync(path)
      return { size: info.size, mtime: info.mtimeMs, path }
    } catch {
      return { path, missing: true }
    }
  }
  return sha256(
    JSON.stringify({
      adapter: 2,
      templateVersion: MOTION_TEMPLATE_VERSION,
      captionTemplateVersion: CAPTION_TEMPLATE_VERSION,
      hyperframes: HYPERFRAMES_VERSION,
      gsap: GSAP_VERSION,
      font: `noto-sans-sc@${FONT_VERSION}:400,700`,
      ffmpeg: file(tools.ffmpeg),
      ffprobe: file(tools.ffprobe),
      chrome: file(chrome),
    }),
  )
}
