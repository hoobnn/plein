import { defineConfig } from '@playwright/test'
import { developmentServers } from './development'
import base from './playwright.config'
import { outputPath } from './run-scope'

const dev = process.env.PLEIN_FLOW_DEV === '1' ? await developmentServers('creation') : undefined
if (dev) process.env.PLEIN_E2E_EXTERNAL_DATA = dev.dataDir

export default defineConfig({
  ...base,
  testMatch: 'creation-end-to-end.spec.ts',
  outputDir: outputPath('creation'),
  workers: 1,
  timeout: 240_000,
  use: dev ? { ...base.use, baseURL: dev.baseURL } : base.use,
  webServer: dev?.webServer,
})
