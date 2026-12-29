import { defineConfig } from '@playwright/test'
import { developmentServers } from './development'
import base from './playwright.config'
import { outputPath } from './run-scope'

/** 开发态保留 React StrictMode 的 effect 重放，使用开发服务器和独立的测试数据库。 */
const dev = await developmentServers('dev')
process.env.PLEIN_E2E_EXTERNAL_DATA = dev.dataDir

export default defineConfig({
  ...base,
  outputDir: outputPath('dev'),
  // 主流程会切换全局 mock 故障模式，由 playwright.creation.config.ts 单独隔离运行。
  testIgnore: ['**/creation-end-to-end.spec.ts'],
  // manifest、gzip 预算和哈希资源检查只适用于生产构建，保留在普通生产配置中。
  grepInvert: /@production/,
  use: { ...base.use, baseURL: dev.baseURL },
  webServer: dev.webServer,
})
