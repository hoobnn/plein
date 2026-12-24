import { openSearchPanel } from '@codemirror/search'
import { useRef } from 'react'
import { Button } from '../../ui/Button'
import { Icon, type IconName } from '../../ui/icons'
import { withShortcut } from '../../ui/keys'
import type { useScriptWriter } from './useScriptWriter'
import { insertMarkup, type WritingCommand } from './writing'
import './script.css'

const snippets: { command: WritingCommand; label: string; icon?: IconName; key?: string }[] = [
  { command: 'scene', label: '场景', icon: 'scene' },
  { command: 'dialogue', label: '对白', icon: 'character' },
  { command: 'voice', label: '旁白', icon: 'mic' },
  { command: 'cut', label: '转场', icon: 'transition' },
  { command: 'bold', label: '粗体', key: 'mod+b' },
  { command: 'italic', label: '斜体', key: 'mod+i' },
  { command: 'link', label: '链接', key: 'mod+k' },
]

export function ScriptToolbar({
  run,
  insertFile,
}: Pick<ReturnType<typeof useScriptWriter>, 'run' | 'insertFile'>) {
  const picker = useRef<HTMLInputElement>(null)
  return (
    <div className="script-tools ui-scrollbar" role="group" aria-label="剧本写作工具">
      {snippets.map(({ command, label, icon, key }) => (
        <Button
          key={command}
          title={withShortcut(label, key)}
          variant="quiet"
          size="sm"
          onClick={() => run(({ view }) => insertMarkup(view, command))}
        >
          {icon && <Icon name={icon} size={14} />}
          {label}
        </Button>
      ))}
      <span className="grow" />
      {(['undo', 'redo'] as const).map((method) => {
        const label = method === 'undo' ? '撤销' : '重做'
        return (
          <Button
            key={method}
            title={withShortcut(label, method === 'undo' ? 'mod+z' : 'mod+shift+z')}
            aria-label={label}
            size="sm"
            iconOnly
            variant="quiet"
            onClick={() =>
              run((editor) => {
                editor[method]()
                editor.focus()
              })
            }
          >
            <Icon name={method} size={16} />
          </Button>
        )
      })}
      <Button
        size="sm"
        iconOnly
        variant="quiet"
        aria-label="查找和替换"
        title={withShortcut('查找和替换', 'mod+f')}
        onClick={() => run(({ view }) => openSearchPanel(view))}
      >
        <Icon name="search" size={16} />
      </Button>
      <Button
        size="sm"
        variant="quiet"
        title="在光标位置插入 Markdown 或纯文本"
        onClick={() => picker.current?.click()}
      >
        <Icon name="upload" size={14} />
        插入文件
      </Button>
      <input
        hidden
        type="file"
        aria-label="插入 Markdown"
        ref={picker}
        accept=".md,.markdown,.mdown,.txt,text/markdown,text/plain"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void insertFile(file)
        }}
      />
    </div>
  )
}
