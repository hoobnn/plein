import type { ChatMessage, ChatTool, ModelSpec } from '@plein/plugin-sdk'
import { CapabilityError } from '@plein/capabilities'

import type { HistoryTurn } from './turn-store'

/** 未声明上下文窗口的模型使用的请求文本字节上限 */
export const TEXT_BYTES = 256 * 1024
export const RESULT_BYTES = 32 * 1024
// 内置智能体带上全部画布能力，工具清单本身就占三万多 token；
// 预算要留得下这份清单，再给对话留出余量。
/** 未声明上下文窗口的模型使用的请求 token 预算（长期兜底） */
export const TEXT_TOKENS = 96000
/** runBuiltinTurn 发给模型的输出上限，也是为输出预留的上限 */
export const OUTPUT_TOKENS = 8192

/** 一次请求的预算：tokens 为输入可用的 token，bytes 只是请求文本的健全性上限 */
export interface ContextBudget {
  tokens: number
  bytes: number
  /** 模型是否声明了上下文窗口；false 时按默认预算 */
  declared: boolean
}
export const DEFAULT_BUDGET: ContextBudget = {
  tokens: TEXT_TOKENS,
  bytes: TEXT_BYTES,
  declared: false,
}

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0

/** 模型声明里与上下文预算有关的两项（来自 modelbay 的模型声明） */
export type ModelWindow = Pick<ModelSpec, 'contextWindow' | 'maxOutputTokens'>

/**
 * 读模型声明的上下文窗口（一次请求能接受的输入加输出 token）和最大输出 token。
 * 只认正数；模型没有声明时返回空。
 */
export function contextWindowOf(spec: ModelWindow | undefined): ModelWindow {
  const { contextWindow, maxOutputTokens } = spec ?? {}
  return {
    ...(positive(contextWindow) ? { contextWindow: Math.floor(contextWindow) } : {}),
    ...(positive(maxOutputTokens) ? { maxOutputTokens: Math.floor(maxOutputTokens) } : {}),
  }
}

/** 为输出预留的 token：模型最大输出与 8192 取小；窗口很小时最多占一半，免得输入预算为零 */
export function outputReserve(window: ModelWindow) {
  const reserve = Math.min(window.maxOutputTokens ?? OUTPUT_TOKENS, OUTPUT_TOKENS)
  return window.contextWindow ? Math.min(reserve, Math.floor(window.contextWindow / 2)) : reserve
}

/**
 * 按模型声明推出请求预算：tokens = 窗口 − 输出预留。
 * 字节上限只做健全性检查（没有平台侧的请求体限制），取 256 KiB 与 tokens × 4 的较大者，
 * 不让大窗口模型被它卡住。未声明窗口的模型沿用默认预算。
 */
export function budgetOf(spec: ModelWindow | undefined): ContextBudget {
  const window = contextWindowOf(spec)
  if (!window.contextWindow) return DEFAULT_BUDGET
  const tokens = window.contextWindow - outputReserve(window)
  return { tokens, bytes: Math.max(TEXT_BYTES, tokens * 4), declared: true }
}
/** 加总后才向上取整，分段核算与序列化完整请求的结果一致。 */
function jsonCost(value: unknown) {
  const text = JSON.stringify(value)
  let ascii = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++
  return {
    bytes: Buffer.byteLength(text),
    tokens: ascii / 4 + (text.length - ascii) * 2,
  }
}
export function textCost(value: unknown) {
  const cost = jsonCost(value)
  return { bytes: cost.bytes, tokens: Math.ceil(cost.tokens) }
}
/**
 * 工具结果超过上限时保留开头：按 UTF-8 字节截断（不切坏多字节字符），末尾追加一行说明。
 * 截断后的总长（含说明）不超过 limit，所以重复调用是幂等的；limit 传 Infinity 关闭。
 */
export function truncateResultText(text: string, limit = RESULT_BYTES): string {
  const buf = Buffer.from(text)
  if (buf.byteLength <= limit) return text
  const note = `\n结果已截断（原 ${Math.ceil(buf.byteLength / 1024)} KiB，保留前 ${Math.floor(limit / 1024)} KiB）；需要完整内容请用 get_canvas_page / get_element_field 等分页工具`
  let end = Math.max(0, limit - Buffer.byteLength(note))
  // buf[end] 是第一个被丢弃的字节；它若是续字节，说明切在字符中间，退回到该字符开头
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8') + note
}
/**
 * 请求是否在预算内。scale 是估算校准系数（平台真实用量 / 本地估算），只改变估算，不改变预算上限。
 */
export function requestWithinBudget(
  messages: ChatMessage[],
  tools: ChatTool[],
  budget: ContextBudget = DEFAULT_BUDGET,
  scale = 1,
) {
  const cost = textCost({ messages, tools })
  return cost.bytes <= budget.bytes && (cost.tokens + messages.length * 16) * scale <= budget.tokens
}
/** 压缩本轮内容时保留原样的最近 tool 消息条数 */
const KEEP_RECENT_TOOLS = 2

const contentLength = (m: ChatMessage) =>
  typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length

export type ChatHistory = ChatMessage[] | HistoryTurn[]
type BudgetReport = (context: {
  tokens: number
  bytes: number
  messages: number
  omittedRounds: number
}) => void
type BudgetLimits = { budget?: ContextBudget; scale?: number }

/** 持久化的轮次可能含排队插话，直接沿用边界。只有旧会话缺少轮次信息。 */
function historyGroups(history: ChatHistory): ChatMessage[][] {
  const groups: ChatMessage[][] = []
  for (const entry of history) {
    if ('messages' in entry) {
      groups.push(entry.messages)
      continue
    }
    if (
      !groups.length ||
      (entry.role === 'user' &&
        typeof entry.content === 'string' &&
        !entry.content.startsWith('系统执行记录'))
    )
      groups.push([])
    groups.at(-1)!.push(entry)
  }
  return groups
}

const OMITTED: ChatMessage = {
  role: 'system',
  content: '较早的若干组完整历史未发送，记录仍保留。不要假装记得省略的信息；必要时读取画布和任务。',
}

/**
 * 同一轮只追加消息，已加载的工具清单变动时才重新计价。缓存只存活到本轮结束。
 * 每条消息先算上一个分隔逗号，最后扣掉末条多算的逗号；其余结构已计入空数组请求。
 */
export function prepareBudget(system: string | readonly string[], history: ChatHistory) {
  const preamble = (typeof system === 'string' ? [system] : system).map((content): ChatMessage => ({
    role: 'system',
    content,
  }))
  const groups = historyGroups(history)
  const costs = new WeakMap<ChatMessage, ReturnType<typeof jsonCost>>()
  const measure = (m: ChatMessage) => {
    let cost = costs.get(m)
    if (!cost) {
      cost = jsonCost(m)
      costs.set(m, cost)
    }
    return cost
  }
  const measureGroup = (messages: ChatMessage[]) => {
    let bytes = 0,
      tokens = 0
    for (const message of messages) {
      const cost = measure(message)
      bytes += cost.bytes
      tokens += cost.tokens
    }
    return { bytes, tokens, count: messages.length }
  }
  const historyCosts = groups.map(measureGroup)
  const fixed = measureGroup(preamble)
  const notice = measureGroup([OMITTED])
  let cached: { tools: ChatTool[]; bytes: number; tokens: number } | undefined

  return (
    current: ChatMessage[],
    tools: ChatTool[],
    report?: BudgetReport,
    { budget = DEFAULT_BUDGET, scale = 1 }: BudgetLimits = {},
  ) => {
    if (cached?.tools !== tools) cached = { tools, ...jsonCost({ messages: [], tools }) }
    let bytes = cached.bytes
    let tokens = cached.tokens
    let count = 0
    const add = (group: ReturnType<typeof measureGroup>, factor = 1) => {
      bytes += factor * group.bytes
      tokens += factor * group.tokens
      count += factor * group.count
    }
    add(fixed)
    for (const group of historyCosts) add(group)
    add(measureGroup(current))
    const separators = () => Math.max(0, count - 1)
    const totalTokens = () => Math.ceil(tokens + separators() / 4) + count * 16
    const fits = () =>
      bytes + separators() <= budget.bytes && totalTokens() * scale <= budget.tokens
    let omitted = 0
    while (!fits() && omitted < groups.length) {
      if (!omitted) add(notice)
      add(historyCosts[omitted++]!, -1)
    }
    const cur = [...current]
    if (!fits()) {
      // 历史省略完仍然超限：只替换早期工具的内容，保留调用和结果的配对与最近两条结果。
      const compressible = current
        .flatMap((m, i) => (m.role === 'tool' ? [i] : []))
        .slice(0, -KEEP_RECENT_TOOLS)
      for (const index of compressible) {
        const old = cur[index]!
        const replacement = {
          ...old,
          content: `[较早的工具结果已省略以节省上下文：${old.toolName ?? '未知工具'}，原 ${contentLength(old)} 字符；需要时重新调用读取]`,
        }
        cur[index] = replacement
        add(measureGroup([old]), -1)
        add(measureGroup([replacement]))
        if (fits()) break
      }
    }
    if (!fits())
      throw new CapabilityError(
        'context_budget_exhausted: 当前需求和工具交换已达到处理预算，已完成的操作保留，请缩小范围后继续',
      )
    report?.({
      bytes: bytes + separators(),
      tokens: totalTokens(),
      messages: count,
      omittedRounds: omitted,
    })
    // 省略提示不带动态组数，使保留轮次不变时的请求前缀保持稳定。
    return [...preamble, ...(omitted ? [OMITTED] : []), ...groups.slice(omitted).flat(), ...cur]
  }
}

/** 单次请求的入口。模型循环通过 prepareBudget 在多步之间共享已核算的前缀。 */
export function budgetMessages(
  system: string | readonly string[],
  history: ChatHistory,
  current: ChatMessage[],
  tools: ChatTool[],
  report?: BudgetReport,
  limits?: BudgetLimits,
) {
  return prepareBudget(system, history)(current, tools, report, limits)
}
