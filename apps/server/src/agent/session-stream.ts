import type { AgentEvent, AgentItem, AgentSession } from '@plein/protocol'

const HEARTBEAT_MS = 25_000
const FRAME_MS = 50
const MAX_PENDING = 128

type Frame = { event: AgentEvent; streaming: boolean }
type TextItem = Extract<AgentItem, { type: 'text' }>

/**
 * 每个 SSE 订阅独立消费。等待套接字可写时只保留同一段文字的最新值，
 * 写出时再编码；一轮结束的完整条目和重连时的会话快照不依赖增量。
 */
export class SessionStream {
  private queue: Frame[] = []
  private resync = false
  private closed = false
  private wake?: () => void
  private sent?: TextItem
  private sentAt = 0

  constructor(
    private deltas: boolean,
    private snapshot: () => AgentSession | null,
  ) {}

  push(event: AgentEvent, streaming = false) {
    if (this.closed) return
    if (event.type === 'deleted') {
      this.resync = false
      this.queue = [{ event, streaming: false }]
      this.wake?.()
      return
    }
    const tail = this.queue.at(-1)
    if (tail?.event.type === 'deleted') return
    if (
      tail?.streaming &&
      tail.event.type === 'item' &&
      event.type === 'item' &&
      event.item.id === tail.event.item.id
    ) {
      tail.event = event
      tail.streaming = streaming
      if (!streaming) this.wake?.()
      return
    }
    if (this.resync && event.type !== 'touch' && event.type !== 'ui') return
    this.queue.push({ event, streaming })
    if (this.queue.length > MAX_PENDING) {
      // 长时间阻塞后一次读回最新状态。快照不包含画布动作，按原顺序保留它们；
      // 若只有画布动作也超限，则每类只保留最终目标和合并后的高亮。
      this.resync = true
      this.queue = this.queue.filter(({ event: e }) => e.type === 'ui' || e.type === 'touch')
      if (this.queue.length > MAX_PENDING) this.mergeActions()
    }
    this.wake?.()
  }

  private mergeActions() {
    const touched = new Set<string>()
    const last = new Map<string, Frame>()
    for (const frame of this.queue) {
      const e = frame.event
      if (e.type === 'touch') for (const id of e.ids) touched.add(id)
      if (e.type !== 'ui') continue
      const key = e.action === 'select' ? 'select' : 'camera'
      last.delete(key)
      last.set(key, frame)
    }
    this.queue = [...last.values()]
    if (touched.size)
      this.queue.push({ event: { type: 'touch', ids: [...touched] }, streaming: false })
  }

  close() {
    this.closed = true
    this.queue = []
    this.sent = undefined
    this.wake?.()
  }

  /** 同时只挂一个可取消的等待。唤醒和断线都会撤掉旧心跳。 */
  private wait(ms: number) {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.wake = undefined
        resolve(true)
      }, ms)
      this.wake = () => {
        clearTimeout(timer)
        this.wake = undefined
        resolve(false)
      }
    })
  }

  async next(): Promise<AgentEvent | 'ping' | null> {
    while (!this.closed) {
      if (this.resync) {
        this.resync = false
        this.sent = undefined
        const session = this.snapshot()
        return session && { type: 'session', session }
      }
      const head = this.queue[0]
      if (!head) {
        if ((await this.wait(HEARTBEAT_MS)) && !this.closed && !this.queue.length) return 'ping'
        continue
      }
      const { event, streaming } = head
      if (event.type === 'item' && event.item.type === 'text' && streaming) {
        const item = event.item
        const prev = this.sent?.id === item.id ? this.sent : undefined
        const remaining = FRAME_MS - (Date.now() - this.sentAt)
        if (prev && this.queue.length === 1 && remaining > 0) {
          await this.wait(remaining)
          continue
        }
        this.sent = item
        this.sentAt = Date.now()
        this.queue.shift()
        if (this.deltas && prev && item.text.startsWith(prev.text))
          return {
            type: 'text_delta',
            id: item.id,
            offset: prev.text.length,
            text: item.text.slice(prev.text.length),
            at: item.at,
          }
        return event
      }
      // 中断的模型流可能没有单独的完成回调，空闲状态前补发当时的全文。
      if (event.type === 'status' && event.status === 'idle' && this.sent) {
        const item = this.sent
        this.sent = undefined
        return { type: 'item', item }
      }
      // 重试可能重置文字；完成、停止或重同步后不再沿用之前的偏移。
      if (
        event.type === 'session' ||
        event.type === 'status' ||
        (event.type === 'item' && event.item.id === this.sent?.id)
      )
        this.sent = undefined
      this.queue.shift()
      return event
    }
    return null
  }
}
