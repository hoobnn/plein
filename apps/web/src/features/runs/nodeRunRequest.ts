import type { Engine } from '@plein/canvas-core'
import { isAiAnalysisType } from '@plein/nodes'
import type { NodeRunOptions } from '@plein/protocol'
import { api } from '../../api/client'
import { findNode } from '../../canvas/nodes'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { previewInputKey, referenceModeOf } from '../generator/previewKey'

/** 无预览面板的生成入口也绑定点击时的输入。等待同步重试时沿用同一份授权。 */
export function nodeRunRequest(
  engine: Engine | null,
  canvasId: string,
  nodeId: string,
  options: NodeRunOptions = {},
) {
  const el = engine?.doc.get(nodeId)
  const node = findNode(useCatalog.getState().catalog, el?.nodeType)
  // AI 拉片必须由专属面板明确预检，不能由通用入口替用户确认。
  if (options.expect || !engine || !node?.capability || isAiAnalysisType(node.type))
    return () => api.runNode(canvasId, nodeId, options)

  const referenceMode = referenceModeOf(node.capability, el?.params)
  const key = () => previewInputKey(engine, nodeId, { referenceMode })
  const clicked = key()
  const check = () => {
    const state = useCanvas.getState()
    if (
      state.engine !== engine ||
      state.canvasId !== canvasId ||
      engine.doc.readOnly ||
      clicked !== key()
    )
      throw new Error('画布或实际输入已变化，请确认后再生成')
  }
  let expect: string | undefined
  return async () => {
    check()
    if (!expect) {
      const input = await api.nodeInput(canvasId, nodeId)
      check()
      if (input.status !== 'ready' || !input.inputHash)
        throw new Error(input.blocked[0]?.message ?? '实际输入尚未准备好，请检查节点')
      expect = input.inputHash
    }
    return api.runNode(canvasId, nodeId, { ...options, expect })
  }
}
