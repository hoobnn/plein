import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

// 安装包使用 macOS 版本，electron-updater 6 使用 os.release() 返回的 Darwin 内核版本。
export const minimumMacOS = '13.0'
export const minimumDarwin = '22.0.0'

const plist = (contents, key) =>
  execFileSync('plutil', ['-extract', key, 'raw', join(contents, 'Info.plist')], {
    encoding: 'utf8',
  }).trim()

function newerThanMinimum(version) {
  const required = version.split('.').map(Number)
  const declared = minimumMacOS.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const difference = (required[i] ?? 0) - (declared[i] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return false
}

/** 修改外层 plist 无法降低 Mach-O 的部署目标。签名前逐一核对主程序、框架和辅助进程。 */
export function verifyMacTargets(contents) {
  if (plist(contents, 'LSMinimumSystemVersion') !== minimumMacOS)
    throw new Error(`安装包声明的 macOS 最低版本应为 ${minimumMacOS}`)
  const frameworks = join(contents, 'Frameworks')
  const names = readdirSync(frameworks)
  const helpers = names.filter((name) => name.endsWith('.app'))
  if (!names.includes('Electron Framework.framework') || !helpers.length)
    throw new Error('安装包缺少 Electron Framework 或 Helper')
  const binaries = [
    join(contents, 'MacOS', plist(contents, 'CFBundleExecutable')),
    ...names
      .filter((name) => name.endsWith('.framework'))
      .map((name) => join(frameworks, name, basename(name, '.framework'))),
    ...helpers.map((name) => join(frameworks, name, 'Contents', 'MacOS', basename(name, '.app'))),
  ]
  for (const binary of binaries) {
    const output = execFileSync('xcrun', ['vtool', '-show-build', binary], { encoding: 'utf8' })
    const versions = [...output.matchAll(/^\s*minos\s+(\d+(?:\.\d+){0,2})\s*$/gm)]
    if (!versions.length) throw new Error(`无法读取 macOS 部署目标：${binary}`)
    for (const [, version] of versions) {
      if (newerThanMinimum(version))
        throw new Error(`${binary} 需要 macOS ${version}，超过声明的 ${minimumMacOS}`)
    }
  }
}
