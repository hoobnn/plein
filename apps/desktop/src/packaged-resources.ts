import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ServerPaths } from './paths'

/** 打包前和启动时使用同一份清单。打包前网页尚在独立的构建目录。 */
export function packagedServerPaths(
  resources: string,
  platform: string,
  stagedWebDist?: string,
): ServerPaths {
  const executable = (name: string) =>
    join(resources, 'ffmpeg', platform === 'win32' ? `${name}.exe` : name)
  const paths = {
    entry: join(resources, 'server', 'main.mjs'),
    cwd: join(resources, 'server'),
    webDist: stagedWebDist ?? join(resources, 'web'),
    ffmpeg: executable('ffmpeg'),
    ffprobe: executable('ffprobe'),
    subtitleFont: join(resources, 'fonts', 'NotoSansCJKsc-Regular.otf'),
  }
  for (const [file, executable, command] of [
    [paths.entry, false, 'pnpm --filter @plein/desktop stage:server'],
    [join(paths.webDist, 'index.html'), false, 'pnpm --filter @plein/web build'],
    [paths.ffmpeg, true, 'pnpm --filter @plein/desktop ffmpeg'],
    [paths.ffprobe, true, 'pnpm --filter @plein/desktop ffmpeg'],
    [paths.subtitleFont, false, 'pnpm --filter @plein/desktop stage:server'],
  ] as const) {
    try {
      if (!statSync(file).isFile()) throw new Error('不是文件')
      accessSync(file, executable && platform !== 'win32' ? constants.X_OK : constants.R_OK)
    } catch {
      const help = stagedWebDist ? `请先运行 ${command}。` : '请重新安装完整应用。'
      throw new Error(`安装包资源缺失或不可访问：${file}。${help}`)
    }
  }
  return paths
}
