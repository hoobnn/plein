import { z } from 'zod'

/** 对外开放的 MCP（让 Claude Desktop、Cursor 等连本机 Plein）：令牌只在生成时返回一次 */

/** 令牌权限：对应能力的副作用等级，令牌只能调用 scope 内的工具 */
export const EXTERNAL_MCP_SCOPES = ['read', 'edit', 'run', 'destructive'] as const
export type ExternalMcpScope = (typeof EXTERNAL_MCP_SCOPES)[number]

/** 令牌的公开信息（不含令牌本身） */
export interface ExternalMcpTokenInfo {
  id: string
  name: string
  scopes: ExternalMcpScope[]
  createdAt: number
  /** 最近一次被使用（进程内记录，重启后清空） */
  lastUsedAt?: number
  /** 每天最多调用运行类工具的次数；批量工具一次调用计一次，重启保留。不设置 = 不限 */
  dailyRunLimit?: number
}

export interface ExternalMcpStatus {
  enabled: boolean
  /** 最早一枚令牌的创建时间 */
  createdAt?: number
  tokens: ExternalMcpTokenInfo[]
}

export const IssueExternalMcpToken = z.object({
  name: z.string().trim().min(1).max(40).default('未命名令牌'),
  scopes: z
    .array(z.enum(EXTERNAL_MCP_SCOPES))
    .min(1)
    .default([...EXTERNAL_MCP_SCOPES]),
  dailyRunLimit: z.number().int().min(1).max(10000).optional(),
})
export type IssueExternalMcpToken = z.input<typeof IssueExternalMcpToken>

export interface ExternalMcpToken extends ExternalMcpTokenInfo {
  token: string
}

/** 审计日志的一条记录：只记工具名、令牌、结果，不记参数 */
export interface ExternalMcpAuditEntry {
  at: number
  token: string
  tool: string
  ok: boolean
  code?: string
  canvasId?: string
}

export type McpClient = 'claude-code' | 'json' | 'claude-desktop'

/** mcp-remote 从环境变量取请求头，避免参数里的空格在部分系统上被拆开 */
const AUTH_ARG = ['Authorization:$', '{AUTH_HEADER}'].join('')

/** 各家客户端的接入配置 */
export function mcpClientConfig(client: McpClient, url: string, token: string) {
  if (client === 'claude-code')
    return `claude mcp add --transport http plein ${url} --header "Authorization: Bearer ${token}"`
  const server =
    client === 'json'
      ? { url, headers: { Authorization: `Bearer ${token}` } }
      : // Claude Desktop 的配置文件只接本机命令，经 mcp-remote 转到 HTTP
        {
          command: 'npx',
          args: ['-y', 'mcp-remote', url, '--header', AUTH_ARG],
          env: { AUTH_HEADER: `Bearer ${token}` },
        }
  return JSON.stringify({ mcpServers: { plein: server } }, null, 2)
}
