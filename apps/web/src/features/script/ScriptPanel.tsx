import { isScriptDocument } from '@plein/doc'
import { STORYBOARD_TYPE } from '@plein/nodes'
import { useDeferredValue, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useDocVersion } from '../../canvas/hooks'
import type { NodeEditorPanelProps } from '../../canvas/NodeEditorHost'
import { findNode } from '../../canvas/nodes'
import { saveElementName } from '../../canvas/rename'
import { SyncDot } from '../../shell/SyncDot'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { Button } from '../../ui/Button'
import { downloadBlob } from '../../ui/download'
import { Icon } from '../../ui/icons'
import { InlineTitle } from '../../ui/InlineTitle'
import { Modal, ModalHeader } from '../../ui/Modal'
import { Segmented } from '../../ui/Segmented'
import { type Heading, parseScript } from './parse'
import { ScriptPreview } from './ScriptPreview'
import { ScriptToolbar } from './ScriptToolbar'
import { connectedBoard, focusScriptBoard } from './storyboard'
import { useScriptWriter } from './useScriptWriter'
import './script.css'

const modes = [
  { value: 'write', label: '编辑' },
  { value: 'split', label: '分栏' },
  { value: 'preview', label: '预览' },
] as const
type Mode = (typeof modes)[number]['value']
const wideScreen = window.matchMedia('(min-width: 920px)')
function watchWidth(refresh: () => void) {
  wideScreen.addEventListener('change', refresh)
  return () => wideScreen.removeEventListener('change', refresh)
}

function Outline({
  headings,
  active,
  onPick,
}: {
  headings: Heading[]
  active?: number
  onPick(line: number): void
}) {
  return (
    <nav className="script-outline ui-scrollbar" aria-label="剧本大纲">
      <h3 className="mb-2 px-2 text-xs font-medium text-ink-muted">大纲</h3>
      {headings.length === 0 && (
        <p className="px-2 text-xs leading-relaxed text-ink-subtle">
          用 # 写剧名，## 写场景，### 写场内段落。标题会在这里自动列出。
        </p>
      )}
      {headings.map(({ line, level, title }) => (
        <button
          key={line}
          type="button"
          title={title}
          aria-current={active === line ? 'location' : undefined}
          style={{ paddingInlineStart: `${Math.min(level, 5) * 8}px` }}
          onClick={() => onPick(line)}
        >
          <span className="truncate">{title}</span>
        </button>
      ))}
    </nav>
  )
}

export default function ScriptPanel(props: NodeEditorPanelProps) {
  const { engine, id, onClose, isCurrent } = props
  const { doc } = engine
  useDocVersion(doc)
  const sync = useCanvas((s) => s.sync)
  const catalog = useCatalog((s) => s.catalog)
  const wide = useSyncExternalStore(watchWidth, () => wideScreen.matches)
  const [choice, setMode] = useState<Mode>('split')
  const [outline, setOutline] = useState<boolean>()
  const [renaming, setRenaming] = useState(false)
  const preview = useRef<HTMLDivElement>(null)
  const writer = useScriptWriter(props, choice !== 'preview')
  const { editable, valid, setError } = writer
  const mode = !editable ? 'preview' : choice === 'split' && !wide ? 'write' : choice
  const showOutline = outline ?? wide
  const el = doc.get(id)
  const source = el?.text ?? ''
  if (!el || !isScriptDocument(el)) return null
  const deferred = useDeferredValue(source)
  const script = useMemo(() => parseScript(deferred), [deferred])
  const name = el?.name || script.title || '未命名剧本'
  const board = connectedBoard(doc, id)
  const active = script.headings.findLast((h) => h.line <= writer.line)?.line
  const jump = (line: number) => {
    if (!wide) setOutline(false)
    if (mode !== 'preview') writer.goTo(line)
    preview.current
      ?.querySelector(`[data-script-line="${line}"]`)
      ?.scrollIntoView({ block: 'start' })
  }
  const exportFile = () => {
    const current = doc.getText(id)
    if (!isCurrent() || !current) return
    const filename = name.replace(/\.(?:md|markdown|mdown|txt)$/i, '').slice(0, 72)
    downloadBlob(
      new Blob([current.toString()], { type: 'text/markdown;charset=utf-8' }),
      `${filename || '未命名剧本'}.md`,
    )
  }
  const showBoard = () => {
    if (!valid()) return
    if (focusScriptBoard(engine, useCatalog.getState().catalog, id)) onClose()
    else setError('请先写入剧本，并确认分镜节点可用')
  }

  return (
    <Modal
      label="剧本创作"
      onClose={onClose}
      size="xl"
      tall
      isolateKeys
      className="script-panel"
      initialFocus={editable ? false : undefined}
    >
      <ModalHeader
        onClose={onClose}
        title={
          <span className="flex min-w-0 items-center gap-2">
            <Button
              variant="quiet"
              size="sm"
              iconOnly
              aria-label="切换大纲"
              aria-pressed={showOutline}
              title="切换大纲"
              onClick={() => setOutline(!showOutline)}
            >
              <Icon name={showOutline ? 'sidebarClose' : 'sidebarOpen'} size={16} />
            </Button>
            {renaming && editable ? (
              <InlineTitle
                label="剧本名称"
                value={name}
                className="min-w-0 grow rounded-md px-2 py-1"
                onDone={(title, expected) => {
                  if (title && valid() && title !== expected) {
                    if (name !== expected) {
                      setError('剧本名称已更新，请确认新名称后再次提交')
                      return { expected: name }
                    }
                    if (!saveElementName(engine, id, title)) {
                      setError('名称未保存，请检查后重试')
                      return
                    }
                  }
                  setError(null)
                  setRenaming(false)
                }}
              />
            ) : (
              <button
                type="button"
                className="truncate py-1.5 text-left hover:text-accent"
                title={editable ? '重命名剧本' : name}
                disabled={!editable}
                onClick={() => setRenaming(true)}
              >
                {name}
              </button>
            )}
          </span>
        }
      >
        {editable && (
          <Segmented
            label="写作视图"
            options={wide ? modes : modes.filter((m) => m.value !== 'split')}
            value={mode}
            onChange={setMode}
          />
        )}
        <Button
          size="sm"
          variant="quiet"
          iconOnly
          aria-label="导出 Markdown"
          title="导出 Markdown (.md)"
          onClick={exportFile}
        >
          <Icon name="download" size={16} />
        </Button>
        {editable && (board || findNode(catalog, STORYBOARD_TYPE)) && (
          <Button
            size="sm"
            variant="primary"
            title={board ? '定位已连接的分镜表' : '连接剧本文本到新的分镜表，稍后手动运行'}
            disabled={!board && !source.trim()}
            onClick={showBoard}
          >
            <Icon name="board" size={14} />
            {board ? '定位分镜' : '连接分镜'}
          </Button>
        )}
      </ModalHeader>
      {mode !== 'preview' && <ScriptToolbar run={writer.run} insertFile={writer.insertFile} />}
      {writer.error && (
        <div role="alert" className="flex items-center gap-2 px-5 py-1 text-sm text-danger">
          {writer.error}
          <Button variant="quiet" size="sm" onClick={() => setError(null)}>
            知道了
          </Button>
        </div>
      )}
      <div className="script-main">
        {showOutline && <Outline headings={script.headings} active={active} onPick={jump} />}
        <div ref={writer.attach} className="script-source" hidden={mode === 'preview'} />
        {mode !== 'write' && <ScriptPreview ref={preview} html={script.html} />}
      </div>
      <footer className="flex flex-none flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-5 py-2 text-xs text-ink-muted tabular-nums">
        <span title="每个二级标题计作一场">{script.scenes} 场</span>
        <span title="Markdown 源码，不含空白字符">{script.characters.toLocaleString()} 字符</span>
        {mode !== 'preview' && <span>第 {writer.line} 行</span>}
        {!editable && <span>{el?.locked ? '已锁定 · 只读' : '只读'}</span>}
        <span className="grow" />
        <SyncDot sync={sync} showLabel />
      </footer>
    </Modal>
  )
}
