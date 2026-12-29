import type {
  AgentApprovalMode,
  AgentContext,
  AgentEvent,
  AgentItem,
  AgentKind,
  AgentSettings,
  AgentSkill,
  AgentSkillDetail,
} from '@plein/protocol'
import type { AssetStore } from '../assets/store'
import type { PluginHost } from '../plugins/host'
import type { EditPlans } from '../runs/edit-plan'
import type { NodeRuns } from '../runs/runs'
import type { LibraryStore } from '../library/store'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import type { Approvals } from './approvals'
import type { AgentChanges } from './changes'
import type { CliEnvironment } from './cli'
import type { CliDriver } from './drivers/types'
import type { TurnExecution } from './execution'
import type { McpServer, McpTool } from './mcp'
import type { AgentPlan } from './plan'
import type { SessionRow, SessionStore } from './session-store'
import type { TurnStore } from './turn-store'

/** 仅流式文字可在 SSE 发送前合并，普通事件均保留。 */
export type SessionListener = (e: AgentEvent, streaming?: boolean) => void

/** 一个会话在内存里的运行期状态 */
export interface Live {
  /** 空闲配置与待验证发送的代次，阻止目录查询回来后复活已取消的工作。 */
  revision: number
  /** 区分真正删除与正常取消后释放缓存。 */
  deleted: boolean
  active: TurnExecution | null
  row: SessionRow
  items: AgentItem[]
  /** 展示条目首次出现的顺序，包含尚未结束的流式文字。 */
  itemIndex: Map<string, number>
  /** 下一个持久化边界需要提交的新增、更新与删除。 */
  dirtyItems: Map<string, AgentItem | null>
  /** 尚未结束的配置查询仍持有本会话。 */
  validating: number
  /** 每轮独立进程，用 CLI 会话 id 续聊 */
  driver: CliDriver | null
  /** 这一轮已经开始到结束之间为 true，防止双击发送起两轮 */
  busy: boolean
  turnTimer: NodeJS.Timeout | null
  token: string
  mcp: McpServer | null
  /** 画布工具（MCP 和内置智能体共用一份，含确认关卡） */
  tools: McpTool[]
  /** 内置智能体已加载的非核心工具名（按加载先后）；只在内存里，重置上下文时清空 */
  loadedTools: string[]
  /** 内置智能体这一轮的取消开关 */
  abort: AbortController | null
  listeners: Set<SessionListener>
  onShutdown: Set<() => void>
  stopped: boolean
  /** 当前这一轮的 id：CLI 的条目 id 加上它才保证唯一 */
  turn: string
  /** 改动集与按轮撤销 */
  changes: AgentChanges
  approvals: Approvals
  plan: AgentPlan
  /** 这一轮的确认方式 */
  mode: AgentApprovalMode
  releaseTimer: NodeJS.Timeout | null
  /** 内置智能体运行中收到的消息：下一步前注入本轮，本轮结束时还剩的转成下一轮 */
  queued: QueuedMessage[]
}

/** 排队中的用户消息：item 已显示在对话里（带 queued 标记），prompt 是排队时拼好的完整提示词 */
export interface QueuedMessage {
  item: Extract<AgentItem, { type: 'user' }>
  prompt: string
  selection?: string[]
}

/** 同一时刻最多排几条 */
export const MAX_QUEUED = 5

/** 服务端启动智能体需要的依赖 */
export interface AgentDeps {
  canvasApi?: (ownerId: string, request: Request) => Promise<Response>
  mediaIndex?: import('../media-index/service').MediaIndex
  checkpoints?: import('../checkpoints/service').CheckpointService
  db: DB
  library: LibraryStore
  rooms: Rooms
  runs: NodeRuns
  host: PluginHost
  assets: AssetStore
  /** 文件进出服务（导入、上传、下载票据） */
  files?: import('../files/services').FileServices
  /** 修改方案（三种入口共用一份） */
  plans?: EditPlans
  dataDir: string
  /** 本机免登录模式才允许：调用 CLI 等于在服务端所在机器上以当前用户身份执行 */
  enabled: boolean
}

/**
 * 会话运行期上下文：条目事件、MCP 构造等拆出去的模块通过它读写会话。
 * 见 CONTRIBUTING.md「结构调整约定 › 数据访问」。
 */
export interface SessionEnv {
  readonly deps: AgentDeps
  readonly store: SessionStore
  readonly turns: TurnStore
  /** 租约释放或最后一个订阅离开后，可卸载历史记录。 */
  readonly retire: (s: Live) => void
}

/**
 * 会话状态机的端口：CLI 传输、内置回合等拆出去的模块只通过它驱动会话，
 * 不依赖 AgentSessions 的内部实现。
 */
export interface SessionHost {
  readonly env: SessionEnv
  /** MCP 地址：桌面端端口随机，服务端准备好后告知 */
  mcpUrl(): string
  /** 找本机 CLI；测试里换成假的 */
  detect(refresh?: boolean): Promise<CliEnvironment>
  /** 开始一轮：挂撤销栈、记用户消息、通知界面 */
  beginTurn(
    s: Live,
    text: string,
    selection?: string[],
    model?: string,
    skill?: AgentSkill,
    prompt?: string,
    itemId?: string,
  ): TurnExecution
  /** 一轮结束（不论成败）：收尾工具、改动集、状态和租约 */
  endTurn(s: Live, turn: TurnExecution): void
  /** 拼这一轮发给模型的提示词 */
  prompt(s: Live, text: string, selection?: string[], skill?: AgentSkillDetail): string
  /** 停止会话当前这一轮 */
  stop(id: string, reason?: string): void
}

/** 每轮对话的上限，防止 CLI 卡住 */
export const TURN_TIMEOUT_MS = 60 * 60 * 1000
/** 没人看着（无事件订阅）也没在跑时，多久后释放画布租约；之后这个会话的改动不能再撤销 */
export const RELEASE_AFTER_MS = 10 * 60 * 1000

/** 会话配置 */
export function settingsOf(row: Pick<SessionRow, 'settings'>): AgentSettings {
  try {
    return JSON.parse(row.settings) as AgentSettings
  } catch {
    return {}
  }
}

/** 存进会话的配置：自动压缩阈值只对内置智能体有意义，CLI 智能体丢弃它 */
export function storableSettings(agent: AgentKind, settings: AgentSettings): AgentSettings {
  if (agent === 'builtin') return settings
  const { compactAt: _, ...rest } = settings
  return rest
}

/** 会话的上下文统计 */
export function contextOf(row: Pick<SessionRow, 'context'>): AgentContext {
  try {
    return JSON.parse(row.context) as AgentContext
  } catch {
    return { source: 'unavailable', messages: 0 }
  }
}

export class AgentError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'busy'
      | 'disabled'
      | 'not_installed'
      | 'not_ready'
      | 'not_undoable'
      | 'invalid_input',
    message: string,
  ) {
    super(message)
  }
}
