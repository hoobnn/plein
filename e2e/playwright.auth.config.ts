import { defineConfig } from '@playwright/test'
import { developmentServers } from './development'
import base from './playwright.config'
import { outputPath } from './run-scope'

// 普通构建由 worker fixture 读取，开发态由各组独立的后端显式开启密码模式。
process.env.PLEIN_E2E_AUTH = '1'
const development = process.env.PLEIN_E2E_AUTH_DEV === '1'
const lifecycle = development ? await developmentServers('auth-lifecycle') : undefined
const other = development ? await developmentServers('auth-other') : undefined

export default defineConfig({
  ...base,
  outputDir: outputPath('auth'),
  testMatch: 'auth-*.auth.ts',
  // 首次建号用例需要空库。即使 --workers=1 或两组并发，也不能共用一个所有者。
  projects: [
    {
      name: 'auth-lifecycle',
      testMatch: 'auth-lifecycle.auth.ts',
      use: lifecycle ? { baseURL: lifecycle.baseURL } : {},
      webServer: lifecycle?.webServer,
    },
    {
      name: 'auth-other',
      testIgnore: 'auth-lifecycle.auth.ts',
      use: other ? { baseURL: other.baseURL } : {},
      webServer: other?.webServer,
    },
  ],
})
