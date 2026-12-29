// 服务端删除画布时同时返回 HTTP 应答和同步连接关闭通知。
// 当前窗口发起的删除只导航一次，由切换器负责选择下一张画布。
interface PendingDeletion {
  current(): boolean
  confirm(): void
}
const pending = new Map<string, PendingDeletion>()

export function trackCanvasDeletion(id: string, current: () => boolean) {
  if (pending.get(id)?.current()) return null
  let confirm!: () => void
  const closed = new Promise<void>((resolve) => {
    confirm = resolve
  })
  const entry = { current, confirm }
  pending.set(id, entry)
  return {
    closed,
    finish() {
      if (pending.get(id) === entry) pending.delete(id)
    },
  }
}

export function confirmCanvasDeletion(id: string) {
  const entry = pending.get(id)
  if (!entry?.current()) return false
  entry.confirm()
  return true
}
