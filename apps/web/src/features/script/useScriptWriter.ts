import { EditorView } from '@codemirror/view'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createMarkdownEditor,
  createMarkdownTarget,
  type MarkdownEditor,
} from '../../canvas/markdownOverlay'
import type { NodeEditorPanelProps } from '../../canvas/NodeEditorHost'
import { isTextFile } from '../../canvas/import'
import { useCanvas } from '../../stores/canvas'
import { useSession } from '../../stores/session'
import { useOverlayClosing } from '../../ui/motion'
import { writingExtensions } from './writing'

function canEdit() {
  const principal = useSession.getState().info?.principal
  return !!principal && principal.role !== 'viewer'
}

/** 预览时保留编辑实例和撤销历史，失去编辑权或替换目标后销毁。 */
export function useScriptWriter(
  { engine, id, isCurrent }: NodeEditorPanelProps,
  showSource: boolean,
) {
  const target = useMemo(() => createMarkdownTarget(engine.doc, id), [engine, id])
  const awareness = useCanvas((s) => s.awareness)
  const closing = useOverlayClosing()
  const principal = useSession((s) => s.info?.principal)
  const editable = !!principal && principal.role !== 'viewer' && target.valid() && !!target.ytext
  const valid = useCallback(
    () => !closing && isCurrent() && target.valid() && canEdit(),
    [closing, isCurrent, target],
  )
  const editor = useRef<MarkdownEditor | null>(null)
  const [line, setLine] = useState(1)
  const [error, setError] = useState<string | null>(null)
  const [host, attach] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!host || !editable || !target.ytext || !valid()) return
    const current = createMarkdownEditor({
      ytext: target.ytext,
      valid,
      awareness,
      extensions: writingExtensions(setLine),
    })
    editor.current = current
    host.appendChild(current.dom)
    return () => {
      editor.current = null
      current.destroy()
      current.dom.remove()
    }
  }, [host, editable, valid, target, awareness])

  useEffect(() => {
    if (!host || !editable || !showSource) return
    const frame = requestAnimationFrame(() => {
      if (!valid()) return
      editor.current?.requestMeasure()
      editor.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [host, editable, showSource, valid])

  function goTo(sourceLine: number) {
    const view = editor.current?.view
    if (!view || !valid() || sourceLine > view.state.doc.lines) return
    const anchor = view.state.doc.line(sourceLine).from
    view.dispatch({
      selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: 'start', yMargin: 20 }),
    })
    view.focus()
  }

  function run(action: (editor: MarkdownEditor) => void) {
    const current = editor.current
    if (!current || !valid() || current.view.composing) return
    current.stopCapturing()
    action(current)
    current.stopCapturing()
  }

  async function insertFile(file: File) {
    setError(null)
    if (!isTextFile(file)) return setError('请选择 Markdown 或纯文本文件')
    const current = editor.current
    if (!current || !valid()) return
    const { doc, selection } = current.view.state
    try {
      const text = (await file.text()).replace(/\r\n?/g, '\n')
      if (!valid() || editor.current !== current) return
      if (current.view.state.doc !== doc || !selection.eq(current.view.state.selection))
        return setError('读取文件时正文或光标已变化，请重新选择插入位置')
      if (!text) return setError('文件为空，未插入内容')
      // 导入不覆盖选中文字；在选区之后插入，整次导入可单独撤销。
      const from = selection.main.to
      const before = from && doc.lineAt(from).from !== from ? '\n\n' : ''
      const after = doc.lineAt(from).to > from ? '\n\n' : ''
      const insert = before + text + after
      run(({ view }) => {
        view.dispatch({
          changes: { from, insert },
          selection: { anchor: from + insert.length },
          scrollIntoView: true,
          userEvent: 'input.paste',
        })
        view.focus()
      })
    } catch {
      if (valid()) setError('读取文件失败，请检查文件编码并重试')
    }
  }

  return { attach, editable, valid, run, line, goTo, insertFile, error, setError }
}
