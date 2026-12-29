import type { AddressInfo } from 'node:net'
import { createAdaptorServer } from '@hono/node-server'
import { WebSocketServer } from 'ws'
import { createServer, type Server } from './app'
import type { Config } from './config'

export interface RunningServer {
  server: Server
  /** 实际监听的端口；配置为 0 时由系统分配 */
  port: number
  url: string
  /** 断开所有连接、保存文档并关闭数据库 */
  close(): Promise<void>
}

/** 启动 HTTP + WebSocket 服务；命令行入口和桌面端都通过它启动 */
export async function startServer(config: Config): Promise<RunningServer> {
  const wss = new WebSocketServer({ noServer: true })
  // createServer 会恢复并派发排队任务，必须先占住端口，否则换端口重启会中断首次提交。
  let server: Server
  const http = createAdaptorServer({
    fetch: (request, env) =>
      server ? server.app.fetch(request, env) : new Response('服务正在启动', { status: 503 }),
    hostname: config.host,
    websocket: { server: wss },
  })
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(config.port, config.host, () => {
        http.off('error', reject)
        resolve()
      })
    })
    server = await createServer(config)
  } catch (error) {
    wss.close()
    if (http.listening) {
      const closed = new Promise<void>((resolve) => http.close(() => resolve()))
      if ('closeAllConnections' in http) http.closeAllConnections()
      await closed
    }
    throw error
  }
  const { address, port, family } = http.address() as AddressInfo
  const host = family === 'IPv6' ? `[${address}]` : address
  // 智能体 CLI 和服务端在同一台机器上，走回环地址
  server.agents.setMcpUrl(`http://127.0.0.1:${port}/mcp`)

  let closing: Promise<void> | null = null
  return {
    server,
    port,
    url: `http://${host}:${port}`,
    close() {
      closing ??= (async () => {
        // 先停止接入并排空传输，避免旧连接在数据库关闭后继续处理请求。
        const drained = Promise.all([
          new Promise<void>((resolve) => http.close(() => resolve())),
          new Promise<void>((resolve) => wss.close(() => resolve())),
        ])
        for (const ws of wss.clients) ws.close(1001, 'server shutdown')
        const timer = setTimeout(() => {
          for (const ws of wss.clients) ws.terminate()
          if ('closeAllConnections' in http) http.closeAllConnections()
        }, 3000).unref()
        try {
          await drained
        } finally {
          clearTimeout(timer)
        }
        // 传输排空的期限不限制备份完成；SQLite 仍由应用清理的最后一步关闭。
        await server.close()
      })()
      return closing
    },
  }
}
