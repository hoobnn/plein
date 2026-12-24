import { composingKey } from '@plein/canvas-core/keyboard'
import { useEffect, useId, useRef, useState } from 'react'

/**
 * 直接改、离开就保存的文本框：没有「保存」按钮，也没有草稿概念。
 * 正在输入时不被外部更新打断；没在输入时跟随文档。
 */
export function Field({
  label,
  value,
  onCommit,
  placeholder,
  rows = 3,
  readOnly,
  hideLabel,
  className = '',
}: {
  label: string
  value: string
  onCommit(value: string): void
  placeholder?: string
  rows?: number
  readOnly?: boolean
  hideLabel?: boolean
  className?: string
}) {
  const id = useId()
  const [draft, setDraft] = useState<string | null>(null)
  const latest = useRef({ draft, value, onCommit })
  latest.current = { draft, value, onCommit }
  const commit = () => {
    const now = latest.current
    if (now.draft !== null && now.draft !== now.value) now.onCommit(now.draft)
    setDraft(null)
  }
  // 切到另一镜或离开页面时，没失焦的内容也要存下来
  useEffect(
    () => () => {
      const now = latest.current
      if (now.draft !== null && now.draft !== now.value) now.onCommit(now.draft)
    },
    [],
  )
  return (
    <div className={`studio-field ${className}`}>
      <label htmlFor={id} className={hideLabel ? 'sr-only' : 'studio-label'}>
        {label}
      </label>
      <textarea
        id={id}
        rows={rows}
        readOnly={readOnly}
        value={draft ?? value}
        placeholder={placeholder}
        className="studio-input ui-scrollbar"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Escape' && !composingKey(event.nativeEvent)) event.currentTarget.blur()
        }}
      />
    </div>
  )
}
