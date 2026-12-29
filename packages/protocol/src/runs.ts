import { z } from 'zod'
import type { CanceledBy, JobRecovery } from './recovery'

export interface NodeRunStarted {
  runId: string
}

/**
 * 本机文档的同步凭据：客户端 `Y.encodeSnapshot(Y.snapshot(ydoc))` 的 base64。
 * 预览实际输入和提交任务时带上；服务端必须已包含这份文档（含删除）才继续，
 * 否则返回 409 sync_pending。只放在请求正文里，不拼进 URL。
 */
export const SyncCredential = z.string().min(1).max(4_000_000)

/** 读取实际输入时带的同步凭据 */
export const NodeInputOptions = z.object({
  expectSnapshot: SyncCredential.optional(),
})
export type NodeInputOptions = z.infer<typeof NodeInputOptions>

/** 只确认服务端是否已收到浏览器这一版文档（含删除），不读文档内容 */
export const SyncCheckRequest = z.object({ expectSnapshot: SyncCredential })
export type SyncCheckRequest = z.infer<typeof SyncCheckRequest>

/** 开始运行单个节点的选项 */
export const NodeRunOptions = z.object({
  /**
   * 用户确认过的实际输入（PreparedInput.inputHash）。带上时，提交前重新准备的结果与它不一致就不运行，
   * 返回 409 input_changed 和新的实际输入，让用户看过再提交
   */
  expect: z.string().max(128).optional(),
  /** 重试用户看到的失败任务；任务已更新时拒绝提交。 */
  retryOf: z.string().min(1).max(256).optional(),
  /** 本机文档尚未同步时拒绝提交，见 SyncCredential */
  expectSnapshot: SyncCredential.optional(),
})
export type NodeRunOptions = z.infer<typeof NodeRunOptions>

/** 停止用户看见的那次运行；不携带 runId 时兼容旧客户端。 */
export const NodeCancelOptions = z.object({ runId: z.string().min(1).max(256).optional() })
export type NodeCancelOptions = z.infer<typeof NodeCancelOptions>

/** @ 引用的资产卡类别；直接 @ 的图片元素是 image */
export type InputRefKind = 'character' | 'scene' | 'prop' | 'style' | 'image' | 'other'

/**
 * 参考图没有（全部）送进模型的原因：
 * - over_limit：超过模型的参考图上限，按优先级舍弃
 * - unsupported：当前节点或模式不收参考图（如生成视频不是「图片参考」模式），仅保留引用名称，不追加文字设定
 * - no_image：被引用者没有可用的参考图（还没生成或没连），仅保留引用名称，不追加文字设定
 * - failed：被引用者的参考图生成失败，仅保留引用名称，不追加文字设定
 */
export type InputRefReason =
  | 'over_limit'
  | 'unsupported'
  | 'no_image'
  | 'failed'
  | 'selection_missing'

/** 提示词里 @ 到的一个引用，在本次运行中实际怎么用 */
export interface InputRef {
  /** 画布上的元素 id（改名不变） */
  elementId: string
  /** 显示名，写了档案项时是「林夏（少年·校服）」 */
  name: string
  kind: InputRefKind
  /** 引用对应的媒体类型；缺省为图片，资产卡的参考图沿用旧记录。 */
  media?: 'image' | 'video' | 'audio'
  /** 用户设为必需：缺失、不可用或放不下时不提交 */
  required: boolean
  /** 它能提供的参考资产 */
  available: string[]
  /** 用户明确选择的角色图片；空数组为仅文字，未设置为自动选择。 */
  selected?: string[]
  /** 实际送进模型的参考资产 */
  sent: string[]
  /** available 里有素材没送，或根本没有素材时的原因 */
  reason?: InputRefReason
  /**
   * 引用命中的档案项 / 视角身份（不含显示名）：同一张卡的不同档案项 / 视角是不同的引用，
   * 服务端据此把它们逐条列入「未送入」。上游文本里的引用没有原文区间，只能靠它。旧执行记录没有。 */
  pickIdentity?: string
}

/** 实际送进某个输入端口的一个值；图片按送入顺序排列 */
export interface InputValue {
  type: 'text' | 'json' | 'image' | 'video' | 'audio'
  assetId?: string
  /** 文本节选（长文本截断） */
  text?: string
  /** 来源元素：连线的上游或 @ 引用的卡片 */
  source?: string
  /** 来源元素上实际取的输出口（如视频节点的 video / lastFrame）；旧记录没有 */
  sourcePort?: string
  /** 来源是节点时，取的是它哪一个结果、哪一次运行产生的 */
  resultId?: string
  runId?: string
  /** text 只是开头，原文更长 */
  truncated?: true
}

/**
 * 实际输入里的一条提示或阻断。code 供程序判断，message 给人看；与某个引用有关时带 elementId。
 * - required_no_image / required_failed / required_unsupported / required_over_limit：必需参考用不上
 * - prepare_failed：准备输入本身失败（上游没结果、@ 重名、音色跨平台等）
 * - optional_dropped：可选参考超过上限没有送入
 * - mention_broken：@ 的名字找不到，可能改过名
 * - profile_miss / profile_conflict：@ 写的档案项不存在或冲突
 * - model_access_unverified：所选模型的当前账户权限未验证，配置或连接检查不能证明可用
 * - voice_unverified / voice_ambiguous：沿用的音色无法校验平台，或引用了多个有音色的角色
 * - unsupported_refs：当前模式不送参考图，仅保留引用名称，不追加文字设定
 */
export type InputIssueCode =
  | 'required_no_image'
  | 'required_failed'
  | 'required_unsupported'
  | 'required_over_limit'
  | 'prepare_failed'
  | 'optional_dropped'
  | 'mention_broken'
  | 'stale_binding'
  | 'profile_miss'
  | 'profile_conflict'
  | 'model_access_unverified'
  | 'voice_unverified'
  | 'voice_ambiguous'
  | 'unsupported_refs'
  | 'prompt_length_hint'
  | 'preset_adjusted'

export interface InputIssue {
  code: InputIssueCode
  message: string
  elementId?: string
}

/** 一张送入图片的来源；同一图片经连线、@、角色选择或绑定去重后会保留全部来源。 */
export type InputReferenceOrigin =
  | 'edge'
  | 'mention'
  | 'role'
  | 'continuation'
  | 'binding'
  | 'preset'

/** 顶部参考素材的唯一数据源：index 与最终提示词里的平台编号一致。 */
export interface InputSentReference {
  index: number
  /** 媒体类型；缺省为图片，兼容只包含图片的旧执行记录。 */
  kind?: 'image' | 'video' | 'audio'
  /** 最终提示词正文里的编号写法（图片节点「图1」、MiniMax 视频「图片1」、其余「@image1」）。 */
  token: string
  /** 视频非参考模式下这张图的用途；有它时前端显示「首帧」「尾帧」，不显示平台编号 */
  role?: 'firstFrame' | 'lastFrame'
  assetId: string
  elementId?: string
  name: string
  origins: InputReferenceOrigin[]
}

export type InputUnsentReason =
  | 'not_sent'
  | 'mention_broken'
  | 'mention_ambiguous'
  | 'over_limit'
  | 'no_image'
  | 'failed'
  | 'unsupported'
  | 'selection_missing'
  | 'stale_binding'

/** 连线、@ 或绑定没有变成实际输入的项，以及可以直接展示给用户的原因。 */
export interface InputUnsentReference {
  assetId?: string
  elementId?: string
  name: string
  reason: InputUnsentReason
  message: string
  origins: InputReferenceOrigin[]
}

/** 画布原文中的一处引用；start/end 使用 JavaScript 字符串下标，end 不包含在引用内。 */
export interface InputPromptReference {
  start: number
  end: number
  text: string
  name: string
  elementId?: string
  /** 当前引用实际送入的同类媒体编号；一张资产卡可以对应多份素材。 */
  indices: number[]
  /** indices 的媒体类型；缺省为图片。 */
  kind?: 'image' | 'video' | 'audio'
  reason?: InputUnsentReason
  message?: string
}

/** PreparedInput 的格式版本；结构变了递增，读旧执行记录时据此兼容 */
export const PREPARED_INPUT_VERSION = 1

/**
 * 一个节点的实际输入：预览、缓存判断和提交共用同一份准备结果。
 * 预览不调用付费生成；提交时重新准备，inputHash 不同说明输入在预览后变过。
 */
export interface PreparedInput {
  v: typeof PREPARED_INPUT_VERSION
  nodeId: string
  nodeType: string
  /** 节点定义版本（参数按它迁移） */
  nodeVersion?: number
  /** 准备时间（毫秒时间戳） */
  preparedAt: number
  /**
   * ready：可以提交；blocked：准备好了但有阻断；unprepared：准备本身失败，
   * 只给出能给的部分，没有 inputHash
   */
  status: 'ready' | 'blocked' | 'unprepared'
  capability?: string
  /**
   * 节点选的模型，没选时缺省。version 是平台声明的模型版本，没声明时缺省；
   * auto 只出现在旧记录里：当时模型留空、由服务端自动选择
   */
  model?: { ref: string; provider: string; title: string; auto?: boolean; version?: string }
  /** 模型的参考图上限；没声明时不限 */
  referenceLimit?: number
  /** 当前模型每次提交的配置估算费用；没有登记价格时缺省 */
  price?: { amount: number; currency: string }
  /** 解析 @ 后的最终提示词（含自动生成的素材说明和上游文本，不隐式追加设定） */
  prompt?: string
  /** 最终提示词的字符数上限；计数包含素材说明、上游文本及分隔符 */
  promptLimit?: number
  /** 计入缓存的有效参数（不含提示词与内部字段） */
  params: Record<string, unknown>
  /** 各输入端口实际送入的值 */
  inputs: Record<string, InputValue[]>
  refs: InputRef[]
  /** 图片生成 / 多模态视频的权威参考素材列表；旧执行记录没有这些字段。 */
  sent?: InputSentReference[]
  /** 未送入的连线、@ 引用与残留绑定。 */
  unsent?: InputUnsentReference[]
  /** 原始提示词中的引用范围及其最终编号或问题。 */
  promptReferences?: InputPromptReference[]
  /** 配音实际使用的音色 */
  voice?: { provider: string; voiceId: string }
  /** 降级与需要用户知道的提示，不阻断运行 */
  notices: InputIssue[]
  /** 阻断运行的问题（必需参考缺失、音色跨平台、上游没结果等）；非空时提交会失败 */
  blocked: InputIssue[]
  /**
   * 缓存键：节点类型与版本、实际模型及其平台插件版本、有效参数与实际输入内容的哈希，带算法版本前缀。
   * 准备失败（unprepared）时缺省
   */
  inputHash?: string
}

/** 整组运行（Frame）的选项 */
export const GroupRunOptions = z.object({
  /** 是否包含视频节点（贵且慢，默认不跑） */
  video: z.boolean().default(false),
  /** 忽略缓存：参数和输入都没变的节点也重新运行 */
  force: z.boolean().default(false),
  /** 本机文档尚未同步时拒绝提交，见 SyncCredential */
  expectSnapshot: SyncCredential.optional(),
})
export type GroupRunOptions = z.infer<typeof GroupRunOptions>

/** 从一个节点出发运行：upstream 运行到此处（含上游），downstream 运行它和下游 */
export const FlowRunOptions = z.object({
  scope: z.enum(['upstream', 'downstream']),
  /** 忽略缓存，范围内的节点全部重新运行 */
  force: z.boolean().default(false),
  /** 本机文档尚未同步时拒绝提交，见 SyncCredential */
  expectSnapshot: SyncCredential.optional(),
})
export type FlowRunOptions = z.infer<typeof FlowRunOptions>

/** 从一个节点发起批量运行（分镜的「批量出分镜图」）：这些节点重新运行，@ 到的卡片的上游先跑 */
export const BatchRunOptions = z.object({
  nodes: z.array(z.string().min(1).max(200)).min(1).max(500),
  /** 本机文档尚未同步时拒绝提交，见 SyncCredential */
  expectSnapshot: SyncCredential.optional(),
})
export type BatchRunOptions = z.infer<typeof BatchRunOptions>

/** 画布上需要重跑的节点 */
export interface StaleNodes {
  /** 自己的参数或输入变了，当前结果已经过期 */
  stale: string[]
  /** 上游过期，跟着需要重跑 */
  upstream: string[]
  /** 上面两类里用户确认过保留现有结果的（见 ImpactDecision）；缓存判断不受影响 */
  kept: string[]
}

export interface GroupRunStarted {
  groupId: string
  /** 组内要运行的节点数 */
  total: number
}

export interface GroupRunSummary {
  succeeded: number
  /** 参数和输入都没变，沿用已有结果 */
  cached: number
  failed: number
  canceled: number
  /** 上游失败或取消而没有运行 */
  skipped: number
  /** 等重新审查的目标数：输入相对批准的计划变了没提交，或候选还没采用；不算失败 */
  review?: number
}

export interface GroupRunState {
  id: string
  status: 'running' | 'done' | 'canceled'
  total: number
  summary?: GroupRunSummary
}

/** 不含凭据、输入、结果 URL 或原始错误的提交核查摘要。 */
export interface SubmissionAudit {
  id: string
  at: number
  callKey: string
  kind:
    | 'submit_started'
    | 'response'
    | 'submit_unknown'
    | 'manual_resubmit'
    | 'manual_attach'
    | 'manual_dismiss'
  attemptId?: string
  requestId?: string
  logId?: string
  httpStatus?: number
  remoteId?: string
  previousState?: string
  previousAt?: number
}

/** 任务面板里的一条运行记录 */
/** 任务状态；与 @plein/doc 的 RunStatus 一致，见 apps/server/src/shared-types.test.ts */
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

export interface JobInfo {
  id: string
  nodeId: string
  nodeType: string
  /** 整组运行时所属的那次运行 */
  groupId?: string
  status: JobStatus
  /** 已尝试次数（含自动重试） */
  attempts: number
  error?: string
  createdAt: number
  startedAt?: number
  finishedAt?: number
  /** 提交时冻结的实际输入（0.2 之前的任务没有） */
  input?: PreparedInput
  /** 恢复状态与可执行的处理；排队、还没提交的任务没有 */
  recovery?: JobRecovery
  /** 提交及人工恢复的持久化核查摘要；成功不代表旧未知请求已核销。 */
  submissionHistory?: SubmissionAudit[]
  /** 已取消时是谁取消的 */
  canceledBy?: CanceledBy
}

export interface GroupInfo extends GroupRunState {
  /** Frame 整组运行时是 Frame，运行到此处 / 运行下游时是出发的节点，按影响运行时是第一个勾选的节点 */
  frameId: string
  /** impact：在「查看影响」里勾选的节点 */
  scope: 'frame' | 'upstream' | 'downstream' | 'impact'
  /** 输入相对启动时变了、等重新审查的目标数 */
  review?: number
  createdAt: number
  finishedAt?: number
}

/** 画布最近的运行记录，新的在前 */
export interface JobList {
  jobs: JobInfo[]
  groups: GroupInfo[]
}

/** 按节点读取各自最新任务，不受画布最近任务窗口影响；每次最多 100 个。 */
export const LatestNodeJobsOptions = z.object({
  nodes: z.array(z.string().min(1).max(128)).max(100),
})
export type LatestNodeJobsOptions = z.infer<typeof LatestNodeJobsOptions>
export interface LatestNodeJobs {
  jobs: JobInfo[]
}
