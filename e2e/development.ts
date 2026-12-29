import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PlaywrightTestConfig } from '@playwright/test'
import { configurationPort, dataPath } from './run-scope'

/**
 * 一对开发态前后端只服务同一组用例。Vite 启动后代理目标固定，
 * 需要独立数据库的组必须同时隔离 Vite 地址、代理端口和数据目录。
 */
export async function developmentServers(
  name: 'dev' | 'creation' | 'auth-lifecycle' | 'auth-other',
) {
  const other = name === 'auth-other'
  const backendPort = await configurationPort(
    name === 'creation'
      ? 'PLEIN_FLOW_PORT'
      : other
        ? 'PLEIN_E2E_AUTH_OTHER_PORT'
        : 'PLEIN_E2E_PORT',
    other ? 2 : 0,
  )
  const webPort = await configurationPort(
    other ? 'PLEIN_E2E_AUTH_OTHER_WEB_PORT' : 'PLEIN_E2E_WEB_PORT',
    other ? 3 : 1,
  )
  const root = join(import.meta.dirname, '..')
  const dataDir = dataPath(name)
  mkdirSync(dirname(dataDir), { recursive: true })
  const backend = `http://127.0.0.1:${backendPort}`
  const baseURL = `http://127.0.0.1:${webPort}`
  const webServer: PlaywrightTestConfig['webServer'] = [
    {
      command: 'node e2e/server-lifecycle.ts',
      cwd: root,
      url: `${backend}/api/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
      env: {
        PLEIN_E2E_SERVER_COMMAND:
          process.env.PLEIN_E2E_SERVER ??
          'apps/server/node_modules/.bin/tsx apps/server/src/main.ts',
        PLEIN_E2E_OWN_DATA: dataDir,
        PLEIN_E2E_RUNNER_PID: String(process.pid),
        PLEIN_PORT: String(backendPort),
        PLEIN_DATA_DIR: dataDir,
        // 服务端只提供 API 和同步，不能意外退回检出中残留的打包页面。
        PLEIN_WEB_DIST: join(dataDir, 'no-static-build'),
        PLEIN_MOCK_PROVIDER: '1',
        PLEIN_AGENT: '0',
        PLEIN_AUTH: name.startsWith('auth-') ? 'password' : 'none',
      },
    },
    {
      command: `../../node_modules/.bin/vp dev --mode e2e --host 127.0.0.1 --port ${webPort} --strictPort`,
      cwd: join(root, 'apps/web'),
      url: baseURL,
      reuseExistingServer: false,
      // Playwright 按顺序启动、反向回收，后端监护进程最终清理该组的临时目录。
      env: { PLEIN_SERVER: backend, PLEIN_E2E_VITE_CACHE: join(dataDir, 'vite-cache') },
    },
  ]
  return { baseURL, dataDir, webServer }
}
