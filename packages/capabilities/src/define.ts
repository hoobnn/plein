import type { PleinDoc } from '@plein/doc'
import type { CastLibraryItem } from './story/cast'
import type {
  Capability,
  CapabilityApproval,
  CapabilityApprovalContext,
  CapabilityExemption,
  CapabilityPrepareContext,
  NodeDefinition,
  NodeDescriptor,
  PreparedCall,
  PromptPresetDefinition,
  VoicePreset,
} from '@plein/plugin-sdk'
import type { z } from 'zod'

/**
 * 能力：用户能做的一件事，声明一次，界面、智能体（MCP / 内置）、插件都调用同一份。
 * 设计见 /mnt/project-files/plans/ai-native-capabilities-2026-10-12.md。
 */

/** 副作用等级：调度层据此决定直接执行、按规则确认还是先问用户 */
export type Effect = 'read' | 'edit' | 'run' | 'destructive'

/**
 * 运行位置：
 * - `doc`：只依赖文档和 CapabilityContext，前后端都能跑；
 * - `server`：要运行队列、资产文件、ffmpeg 等服务端设施；
 * - `client`：要界面（相机、选区、面板）。
 */
export type Where = 'doc' | 'server' | 'client'

/** 工具分组：内置智能体按组按需加载，⌘K 按组归类 */
export type Group =
  | 'read'
  | 'edit'
  | 'run'
  | 'media'
  | 'story'
  | 'library'
  | 'project'
  | 'ui'
  | 'plugin'

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  /** 可下载文件的链接（MCP resource_link）；uri 是带短期票据的地址 */
  | {
      type: 'resource_link'
      uri: string
      name: string
      mimeType?: string
      description?: string
    }

const CONTENT = Symbol('plein:content')

/** 图文混排的结果（如看图）；普通结果直接返回对象，由适配层序列化 */
export interface ContentResult {
  [CONTENT]: true
  content: ContentBlock[]
}

export function content(blocks: ContentBlock[]): ContentResult {
  return { [CONTENT]: true, content: blocks }
}

export function isContent(v: unknown): v is ContentResult {
  return typeof v === 'object' && v !== null && CONTENT in v
}

/** 可预期的失败：消息原样告诉调用方（模型或用户），说明下一步怎么做 */
export class CapabilityError extends Error {}

export interface NodeTypeInfo {
  def: NodeDefinition
  descriptor: NodeDescriptor
  /** 有执行器（或是 inline 节点），能运行 */
  runnable: boolean
}

/** 节点类型目录：服务端查插件注册表，浏览器查 catalog */
export interface NodeCatalog {
  /** 某类型的最新版本 */
  latest(type: string): NodeTypeInfo | undefined
  /** 全部类型的最新版本 */
  all(): NodeTypeInfo[]
  /** 已启用、支持该模型能力的模型 */
  models(capability: Capability): Array<{ ref: string; title: string; voices?: VoicePreset[] }>
  /** 该能力的默认模型（设置里指定，新建节点时写进节点）；没有时为空串 */
  defaultModel(capability: Capability): string
  /** 提示词预设（内置 + 插件） */
  prompts(): Array<PromptPresetDefinition & { images?: string[] }>
}

export interface AssetMeta {
  kind: string
  mime?: string
  width?: number
  height?: number
  duration?: number
  videoDuration?: number
}

/** 能力运行时拿到的上下文；两端各实现一次 */
export interface CapabilityContext {
  /** 当前画布身份，复制范围等文档外上下文；缺失时不猜测。 */
  canvasId?: string
  /** 同步读写当前画布；写入带调用方的 origin（用户 / 某个智能体会话），撤销按它归属 */
  withDoc<T>(fn: (doc: PleinDoc) => T): T
  nodes: NodeCatalog
  assetMeta(id: string): AssetMeta | undefined
  /** 旧视频可能尚未记录画面时长，在写入固定段前补齐。 */
  loadAssetMeta?(id: string): Promise<AssetMeta | undefined>
  /** 用户此刻看着的画布区域（世界坐标）；不知道时为空。空画布上新建的东西放在视野中央 */
  viewport?(): { x: number; y: number; w: number; h: number } | null | undefined
  /** 资产库条目和当前项目；没有资产库（本地演示、测试）时不给 */
  library?(): { items: CastLibraryItem[]; projectId: string | null }
}

export type CapabilityDefinition<
  S extends z.ZodObject = z.ZodObject,
  C extends CapabilityContext = CapabilityContext,
> = {
  /** 全局唯一，只用小写字母、数字和下划线（MCP 工具名直接用它） */
  name: string
  /** 给人看：界面、⌘K、智能体面板 */
  title: string
  /** 给模型看：做什么、什么时候用、注意什么 */
  description: string
  group: Group
  where: Where
  /** 操作可能联系画布和本机之外的服务。 */
  openWorld?: boolean
  /** 编辑本身需要显式同意；有 approval 时由它决定哪些输入需要确认。 */
  confirmEdits?: boolean
  /** 同一次调用还会产生其他效果时，外部令牌必须一并授权。 */
  additionalScopes?: (input: z.output<S>) => readonly Effect[]
  /** 工作区操作无需当前画布；同一工具的可选落盘到画布行为可按已校验参数决定。 */
  requiresCanvas?: false | ((input: z.output<S>) => boolean)
  /**
   * 确认的说法，以及显式放行（exempt）：返回 { reason, ids } 或 { exempt } = 要确认 / 放行，
   * 两种审批模式同样生效；返回 null 等价于没声明，继续走调度器的统一回退链
   * （always 都问；rules 里破坏性的、插件能力花钱或删东西的问，其它不问）。
   * extra.mode 只读，用于生成说明文案；是否必须确认由调度层兜底，声明关不掉通用回退。
   */
  approval?: (
    input: z.output<S>,
    ctx: C,
    extra: CapabilityApprovalContext,
  ) => CapabilityApproval | CapabilityExemption | null
  /**
   * 执行前的准备流程（批次计划、输入预检、方案确认）。调度器读到声明后通用分派：
   * answer 直接返回给调用方；否则按 request（或审批模式）建确认单，
   * 批准后运行 run，未声明时运行原调用。
   */
  prepare?: (
    input: z.output<S>,
    ctx: C,
    extra: CapabilityPrepareContext,
  ) => PreparedCall | null | Promise<PreparedCall | null>
  input: S
  /**
   * 出现在 ⌘K 命令面板里：按当前选区生成输入（返回 null 表示当前选区不适用，不显示）。
   * 没有这一项的能力只给智能体用。
   */
  palette?: {
    fromSelection(ids: string[], doc: PleinDoc): z.input<S> | null
    /** 快捷键提示，如 mod+g */
    shortcut?: string
  }
  /** 返回结构化结果（字符串、对象或 content()）；失败抛 CapabilityError */
  run(ctx: C, input: z.output<S>): unknown
} & (
  | { effect: Effect; effects?: never }
  /** 发现阶段按可用等级筛选，执行阶段仍按本次输入独立检查。 */
  | { effect: (input: z.output<S>, ctx: C) => Effect; effects: readonly [Effect, ...Effect[]] }
)

const NAME = /^[a-z][a-z0-9_]{0,63}$/

export function defineCapability<
  S extends z.ZodObject,
  C extends CapabilityContext = CapabilityContext,
>(def: CapabilityDefinition<S, C>): CapabilityDefinition<z.ZodObject, C> {
  if (!NAME.test(def.name)) throw new Error(`能力名 ${def.name} 只能用小写字母、数字和下划线`)
  return def as unknown as CapabilityDefinition<z.ZodObject, C>
}

/** 绑定上下文类型的 defineCapability（服务端、客户端能力用）：capabilityFor<ServerContext>()({...}) */
export function capabilityFor<C extends CapabilityContext>() {
  return <S extends z.ZodObject>(def: CapabilityDefinition<S, C>) => defineCapability<S, C>(def)
}
