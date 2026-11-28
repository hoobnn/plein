import { STAGE_TYPE } from '@plein/nodes'
import { lazy } from 'react'
import { NodeEditorHost } from '../../canvas/NodeEditorHost'

// three.js 只在打开构图时加载，画布页面不背这份体积
const StagePanel = lazy(() => import('./StagePanel').then((m) => ({ default: m.StagePanel })))

/** 3D 构图编辑器：全屏浮层，关闭时销毁 WebGL 上下文 */
export function StageEditor() {
  return (
    <NodeEditorHost
      nodeType={STAGE_TYPE}
      label="构图"
      editor="stage"
      close={(state) => state.openStage(null)}
      panel={StagePanel}
    />
  )
}
