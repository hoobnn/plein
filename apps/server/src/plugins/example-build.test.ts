import { execFileSync } from 'node:child_process'
import { cpSync, readFileSync, statSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it } from 'vite-plus/test'
import { tempDir } from '../testing'

const repo = resolve(import.meta.dirname, '../../../..')
const example = 'examples/plugins/acme-echo'

it.each(['仓库根目录', '插件目录'])(
  '从%s打包示例，清单和入口都在指定目录',
  (from) => {
    // 在独立目录运行，避免默认输出或错误的相对路径写入实际示例目录。
    const root = tempDir('plein-example-build-')
    const here = join(root, example)
    for (const file of ['src', 'build.mjs', 'plein-plugin.json']) {
      cpSync(join(repo, example, file), join(here, file), { recursive: true })
    }
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'junction')
    const cwd = from === '仓库根目录' ? root : here
    for (const output of ['relative', join(root, 'absolute'), undefined]) {
      const args = output ? [output] : []
      execFileSync(process.execPath, [join(here, 'build.mjs'), ...args], { cwd })
      const dir = output ? resolve(cwd, output) : here
      const manifest = JSON.parse(readFileSync(join(dir, 'plein-plugin.json'), 'utf8'))
      expect(statSync(join(dir, manifest.main.server)).isFile()).toBe(true)
    }
  },
  30_000,
)
