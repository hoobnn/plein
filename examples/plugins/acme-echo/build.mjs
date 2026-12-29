// 把插件和它用到的 SDK、zod 打成一个文件：子进程只能读插件自己的目录，不能从外面的 node_modules 加载
// 用法：node build.mjs [输出目录]，默认输出到本目录的 dist/
import { cpSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'vite-plus/pack'

const here = import.meta.dirname
// 打包器以 here 为工作目录，先按调用者的目录固定输出位置，确保入口和清单放在一起。
const out = resolve(process.argv[2] ?? here)
mkdirSync(join(out, 'dist'), { recursive: true })
await build({
  config: false,
  cwd: here,
  entry: { server: join(here, 'src/server.ts') },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outDir: join(out, 'dist'),
  clean: false,
  dts: false,
  deps: { alwaysBundle: () => true },
  logLevel: 'warn',
})
if (out !== here) cpSync(join(here, 'plein-plugin.json'), join(out, 'plein-plugin.json'))
