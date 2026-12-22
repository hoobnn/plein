import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context, MiddlewareHandler } from 'hono'
import { compress } from 'hono/compress'

/** 反向代理加的请求头：带着任意一个就说明响应还要经过网络 */
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-real-ip', 'via']

/** 桌面端和本机浏览器直连：传输不花时间，压缩、解压反而拖慢首次打开 */
function direct(c: Context) {
  if (PROXY_HEADERS.some((name) => c.req.header(name))) return false
  let address: string | undefined
  try {
    address = getConnInfo(c).remote.address
  } catch {
    // 进程内调用没有连接信息
    return false
  }
  return address === '::1' || !!address?.replace(/^::ffff:/, '').startsWith('127.')
}

/**
 * API JSON 和前端脚本的响应压缩。阈值避免小响应承担压缩开销，
 * Range、图片和音视频由中间件按响应类型自动跳过；本机直连不压缩。
 */
export function compressRemote(): MiddlewareHandler {
  const handler = compress({ threshold: 1024 })
  return (c, next) => (direct(c) ? next() : handler(c, next))
}
