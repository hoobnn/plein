import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { search, searchKeymap } from '@codemirror/search'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { composingKey } from '@plein/canvas-core/keyboard'

const commands = {
  scene: { before: '## ', hint: '场景', after: '' },
  dialogue: { before: '**', hint: '角色', after: '**：' },
  voice: { before: '> ', hint: '旁白', after: '' },
  cut: { before: '---\n\n', hint: '', after: '' },
  bold: { before: '**', hint: '粗体', after: '**' },
  italic: { before: '*', hint: '斜体', after: '*' },
  link: { before: '[', hint: '链接文字', after: '](https://)' },
}

export type WritingCommand = keyof typeof commands

/** 只更新光标或选区所在的范围，保留其余协作文本的身份。 */
export function insertMarkup(view: EditorView, command: WritingCommand) {
  const { doc, selection } = view.state
  const { from, to } = selection.main
  const { before, hint, after } = commands[command]
  const selected = doc.sliceString(from, to)
  const block =
    command === 'scene' || command === 'dialogue' || command === 'voice' || command === 'cut'
  const start = block && doc.lineAt(from).from < from ? '\n\n' : ''
  const end = block && command !== 'cut' && doc.lineAt(to).to > to ? '\n\n' : ''
  const body = selected || hint
  const anchor = from + start.length + before.length
  view.dispatch({
    changes: { from, to, insert: start + before + body + after + end },
    selection:
      command === 'link' && selected
        ? { anchor: anchor + body.length + 2, head: anchor + body.length + after.length - 1 }
        : { anchor, head: anchor + body.length },
    scrollIntoView: true,
    userEvent: 'input',
  })
  view.focus()
  return true
}

const style = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '600', color: 'var(--accent)' },
  { tag: tags.strong, fontWeight: '650' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: 'var(--accent)', textDecoration: 'underline' },
  { tag: [tags.quote, tags.monospace], color: 'var(--ink-muted)' },
  { tag: tags.processingInstruction, color: 'var(--ink-subtle)' },
])

export function writingExtensions(onLine: (line: number) => void) {
  return [
    EditorView.contentAttributes.of({ 'aria-label': '剧本正文' }),
    placeholder('写下第一场戏，或插入 Markdown 文件…'),
    EditorState.phrases.of({
      Find: '查找',
      Replace: '替换',
      next: '下一个',
      previous: '上一个',
      all: '全选',
      'match case': '区分大小写',
      'by word': '全词',
      regexp: '正则表达式',
      replace: '替换',
      'replace all': '全部替换',
      close: '关闭查找',
    }),
    syntaxHighlighting(style),
    search({ top: true }),
    keymap.of([
      { key: 'Mod-b', run: (view) => insertMarkup(view, 'bold') },
      { key: 'Mod-i', run: (view) => insertMarkup(view, 'italic') },
      { key: 'Mod-k', run: (view) => insertMarkup(view, 'link') },
      ...searchKeymap,
    ]),
    EditorView.domEventHandlers({
      keydown(event) {
        if (composingKey(event)) event.stopPropagation()
        return false
      },
    }),
    EditorView.updateListener.of(({ state, selectionSet, docChanged }) => {
      if (selectionSet || docChanged) onLine(state.doc.lineAt(state.selection.main.head).number)
    }),
  ]
}
