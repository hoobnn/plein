// @vitest-environment happy-dom
import type { Engine } from '@plein/canvas-core'
import { createDoc, createElement, deleteElements, scriptDocument, setText } from '@plein/doc'
import { StrictMode } from 'react'
import { expect, it } from 'vite-plus/test'
import * as Y from 'yjs'
import { useCanvas } from '../../stores/canvas'
import { useSession } from '../../stores/session'
import { act, renderApp, screen, waitFor } from '../../testing/render'
import { ErrorBoundary } from '../../ui/ErrorBoundary'
import { ScriptEditor } from './ScriptEditor'

it.each(['viewer', 'editor'] as const)(
  '%s 查看中的剧本被协作者删除后，画布仍可打开并更新其他剧本',
  async (role) => {
    const doc = createDoc()
    const remote = createDoc()
    const script = createElement(doc, { ...scriptDocument('# 雨夜\n\n梗概'), x: 0, y: 0 })
    const other = createElement(doc, { ...scriptDocument('# 清晨'), x: 400, y: 0 })
    doc.flush()
    Y.applyUpdate(remote.ydoc, Y.encodeStateAsUpdate(doc.ydoc))
    useSession.setState({
      info: { principal: { id: 'local', role }, authRequired: false, needsSetup: false },
    })
    useCanvas.setState({ engine: { doc } as Engine, script })
    const { unmount } = renderApp(
      <StrictMode>
        <ErrorBoundary>
          <ScriptEditor />
        </ErrorBoundary>
      </StrictMode>,
      { deferredMotion: true },
    )
    try {
      // 首次打开按需加载剧本面板和 Markdown 编辑器。
      await screen.findByText('梗概', undefined, { timeout: 3000 })
      deleteElements(remote, [script])
      act(() => {
        Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(remote.ydoc))
        doc.flush()
      })
      expect(doc.has(script)).toBe(false)
      await waitFor(() => expect(useCanvas.getState().script).toBeNull())
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('dialog')).toBeNull()
      act(() => useCanvas.getState().openScript(other))
      await screen.findByRole('dialog', { name: '剧本创作' })
      act(() => {
        setText(doc, other, '# 清晨\n\n公交车驶入车站')
        doc.flush()
      })
      await screen.findByText('公交车驶入车站')
    } finally {
      unmount()
      for (const current of [doc, remote]) {
        current.destroy()
        current.ydoc.destroy()
      }
    }
  },
)
