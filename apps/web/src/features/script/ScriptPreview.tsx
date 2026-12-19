/* oxlint-disable jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-tabindex, react/no-danger */
import { type MouseEvent, type Ref } from 'react'

/** 预览内的标题和脚注只滚动本文，不能覆盖应用的 hash 路由。 */
function followReference(event: MouseEvent<HTMLDivElement>) {
  const link = event.target instanceof Element && event.target.closest('a')
  const href = link && link.getAttribute('href')
  if (!href || !href.startsWith('#')) return
  event.preventDefault()
  const root = event.currentTarget
  if (href === '#') {
    root.scrollTop = 0
    return
  }
  let hash: string
  try {
    hash = decodeURIComponent(href.slice(1))
  } catch {
    return
  }
  const anchor = CSS.escape(hash.toLowerCase())
  const node =
    root.querySelector(`[data-script-anchor="${anchor}"]`) ??
    root.querySelector(`#${CSS.escape(hash)}`)
  node?.scrollIntoView({ block: 'start' })
}

export function ScriptPreview({ html, ref }: { html: string; ref: Ref<HTMLDivElement> }) {
  return (
    <div
      ref={ref}
      className="script-preview ui-scrollbar"
      role="region"
      aria-label="剧本预览"
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- preview region needs keyboard scrolling
      tabIndex={0}
      onClick={followReference}
    >
      {html ? (
        <div className="plein-md" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <p className="text-sm text-ink-subtle">写下正文后，这里会显示排版效果。</p>
      )}
    </div>
  )
}
