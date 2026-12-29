import { SHOT_SLOTS } from '@plein/plugin-sdk'
import { PLAN_IMAGE_KEYS, PlanImages, presetImagesOf } from './presetImages'
import { shotStateOf, slotsFor } from './shotPresets'
import { designOf, VISUAL_KEYS, VISUAL_LABELS } from './creativeControls'

const sources = {
  ...VISUAL_LABELS,
  bundle: '创作组合',
  style: '画风',
  'camera.move': '运镜',
  'camera.shot': '景别',
  'camera.angle': '角度',
  'camera.light': '光影',
  cameraMotion: '运镜',
  cameraAngle: '角度',
  lighting: '光影',
  recipe: '配方',
}

export interface AppliedImage {
  assetId: string
  name: string
  /** 在平台的素材说明段里标明预设图的用途，配方可有各种用途，不猜测主体。 */
  use: 'style' | 'composition' | 'generic'
}

/** 生成只读取作品里的快照，不依赖选用者的个人目录，也不按相同文字反查图片。 */
export function appliedPresetImages(
  params: Record<string, unknown> | undefined,
  capability?: string,
): AppliedImage[] {
  if (!params || !['image.generate', 'video.generate', 'text.chat'].includes(capability ?? ''))
    return []
  if (!params.recipeImages && !params.shotPresets && !params.planImages && !params.creative)
    return []
  const seen = new Set<string>()
  const result: AppliedImage[] = []
  const add = (key: keyof typeof sources, images?: string[], title?: string) => {
    for (const assetId of images ?? []) {
      if (seen.has(assetId)) continue
      seen.add(assetId)
      const name = sources[key] + (title ? ' · ' + title : '参考图')
      const use = ['recipe', 'bundle', 'wardrobe', 'era', 'action'].includes(key)
        ? 'generic'
        : [
              'style',
              'camera.light',
              'lighting',
              'palette',
              'emotion',
              'weather',
              'timeOfDay',
              'material',
            ].includes(key)
          ? 'style'
          : 'composition'
      result.push({ assetId, name, use })
    }
  }
  add('recipe', presetImagesOf(params.recipeImages))
  if (capability === 'text.chat') return result
  if (params.shotPresets) {
    const state = shotStateOf(params.shotPresets)
    for (const key of slotsFor(capability)) {
      const item = state.picks[key] && state.applied?.[key]
      if (item) add(key, item.images, item.title)
    }
  }
  const plan = params.planImages ? PlanImages.safeParse(params.planImages).data : undefined
  if (plan)
    for (const key of PLAN_IMAGE_KEYS)
      if (key !== 'cameraMotion' || capability === 'video.generate') add(key, plan[key])
  const design = designOf(params.creative)
  for (const key of ['bundle', ...VISUAL_KEYS] as const) {
    const choice = design[key]
    // 排除示例不能作为正面参考送入。
    if (choice && key !== 'negative') add(key, choice.images, choice.title)
  }
  return result
}

/** 只移除当前节点上的预设参考，保留提示词、手动连线、预设本身和其他节点。 */
export function removePresetImage(params: Record<string, unknown>, assetId: string) {
  const patch: Record<string, unknown> = {}
  const without = (ids: string[]) => {
    const left = ids.filter((id) => id !== assetId)
    return left.length ? left : undefined
  }
  const recipe = presetImagesOf(params.recipeImages)
  if (recipe?.includes(assetId)) patch.recipeImages = without(recipe)
  const design = designOf(params.creative)
  for (const choice of Object.values(design)) {
    if (!choice?.images?.includes(assetId)) continue
    choice.images = without(choice.images)
    patch.creative = design
  }
  const state = shotStateOf(params.shotPresets)
  for (const key of SHOT_SLOTS) {
    const item = state.applied?.[key]
    if (!item?.images?.includes(assetId)) continue
    item.images = without(item.images)
    patch.shotPresets = state
  }
  const plan = PlanImages.safeParse(params.planImages).data
  if (plan)
    for (const key of PLAN_IMAGE_KEYS) {
      const images = plan[key]
      if (!images?.includes(assetId)) continue
      const left = without(images)
      if (left) plan[key] = left
      else delete plan[key]
      patch.planImages = Object.keys(plan).length ? plan : undefined
    }
  return patch
}
