import { DEFAULT_SERVER_PORT } from '@plein/protocol/local-server'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, lazyPlugins } from 'vite-plus'

/** 开发时接口、MCP 与同步都转发到本地服务端（pnpm dev:server） */
const server = process.env.PLEIN_SERVER ?? `http://127.0.0.1:${DEFAULT_SERVER_PORT}`

export default defineConfig({
  // 开发态回归会并行启动多个 Vite 实例。它们的进程锁和依赖预构建必须各自独立。
  cacheDir: process.env.PLEIN_E2E_VITE_CACHE,
  plugins: lazyPlugins(() => [react(), tailwindcss()]),
  test: { setupFiles: ['./src/testing/setup.ts'] },
  // JASSUB 用 new URL(..., import.meta.url) 找自己的 worker 和 wasm，预构建会打乱相对路径
  optimizeDeps: {
    exclude: ['jassub'],
    // 被排除的 ESM 包仍需单独预构建其嵌套 CommonJS 依赖。
    include: ['jassub > throughput'],
  },
  worker: { format: 'es' },
  build: { manifest: true },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: server },
      '/mcp': { target: server },
      '/sync': { target: server, ws: true },
    },
  },
})
