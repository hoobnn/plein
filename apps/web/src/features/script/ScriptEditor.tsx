import { lazy } from 'react'
import { NodeEditorHost } from '../../canvas/NodeEditorHost'

const ScriptPanel = lazy(() => import('./ScriptPanel'))

export function ScriptEditor() {
  return (
    <NodeEditorHost
      label="剧本"
      editor="script"
      close={(state) => state.openScript(null)}
      panel={ScriptPanel}
    />
  )
}
