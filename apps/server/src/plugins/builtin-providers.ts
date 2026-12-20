import {
  arkPlanPlugin,
  arkPlugin,
  bailianPlugin,
  bailianPlanPlugin,
  qwenPlanPlugin,
  compatiblePlugin,
  doubaoPlugin,
  minimaxPlugin,
  mockPlugin,
  openaiPlugin,
} from '@plein/providers'
import { externalCanvasPlugin } from './external-canvas-provider'

/** 新节点自动选模型时沿用此注册顺序。测试平台仅在显式启用时加入。 */
export function builtinProviders(mock: boolean) {
  return [
    ...(mock ? [mockPlugin] : []),
    minimaxPlugin,
    doubaoPlugin,
    bailianPlugin,
    bailianPlanPlugin,
    qwenPlanPlugin,
    arkPlugin,
    arkPlanPlugin,
    openaiPlugin,
    compatiblePlugin,
    externalCanvasPlugin,
  ]
}
