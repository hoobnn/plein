import { compositionAssetIds, type NodeResult } from '@plein/doc'
import {
  aiAnalysisAssets,
  DELIVERY_CHECK_TYPE,
  deliveryCheckAssets,
  isAiAnalysisType,
  SHOT_ANALYSIS_TYPE,
  shotAnalysisAssets,
} from '@plein/nodes'

/** 素材索引与来源定位共用。只有声明了引用格式的 JSON 结果才解析其中的素材。 */
export function resultAssetReferences(nodeType: string | undefined, result: NodeResult) {
  const { value } = result
  const base = `result/${result.id}`
  const nested = (path: string, ids: string[]) =>
    ids.map((assetId) => ({ assetId, locator: `${base}/${path}/${assetId}` }))
  if ('assetId' in value)
    return [
      { assetId: value.assetId, locator: base },
      ...nested('composition', compositionAssetIds(value.compositionSource)),
    ]
  if (value.type !== 'json') return []
  if (nodeType === SHOT_ANALYSIS_TYPE) return nested('analysis', shotAnalysisAssets(value.value))
  if (nodeType === DELIVERY_CHECK_TYPE)
    return nested('delivery-check', deliveryCheckAssets(value.value))
  if (isAiAnalysisType(nodeType)) return nested('ai-analysis', aiAnalysisAssets(value.value))
  return []
}
