import type { CanvasElement } from '@plein/doc'
import { useEffect, useRef } from 'react'
import { useCanvas } from '../../stores/canvas'

/** 导出从进行中变成完成时提示一次；打开页面时已经完成的不提示 */
export function useExportNotice(el: CanvasElement | undefined, label: string) {
  const status = el?.run?.status
  const previous = useRef(status)
  useEffect(() => {
    const before = previous.current
    previous.current = status
    if (status === 'succeeded' && (before === 'running' || before === 'queued'))
      useCanvas.getState().notify(`${label}已导出，可以下载`)
  }, [status, label])
}
