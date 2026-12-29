import type { BrowserWindow } from 'electron'

/** 系统只有一个进度条。下载期间优先显示更新，结束后恢复最新的任务进度。 */
export class WindowProgress {
  private jobs?: number
  private download?: number

  constructor(private window: () => BrowserWindow | null) {}

  set(source: 'jobs' | 'download', progress: number | undefined) {
    const previous = this.download ?? this.jobs
    this[source] = progress
    if (previous !== (this.download ?? this.jobs)) this.refresh()
  }

  /** 窗口重建时，即使上次的进度事件发生在没有窗口时也能恢复。 */
  refresh() {
    const win = this.window()
    if (win && !win.isDestroyed()) win.setProgressBar(this.download ?? this.jobs ?? -1)
  }
}
