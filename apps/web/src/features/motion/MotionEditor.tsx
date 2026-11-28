import { MOTION_TYPE } from '@plein/nodes'
import { lazy } from 'react'
import { NodeEditorHost } from '../../canvas/NodeEditorHost'

// SDK 与编辑器只随动态合成面板加载。
const MotionPanel = lazy(() => import('./MotionPanel').then((m) => ({ default: m.MotionPanel })))

export function MotionEditor() {
  return (
    <NodeEditorHost
      nodeType={MOTION_TYPE}
      label="动态合成"
      editor="motion"
      close={(state) => state.openMotion(null)}
      panel={MotionPanel}
    />
  )
}
