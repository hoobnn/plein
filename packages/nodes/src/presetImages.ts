import { z } from 'zod'

/** 预设只保存当前账号的图片资产编号，顺序也是应用时的参考顺序。 */
export const PRESET_IMAGE_LIMIT = 4
const imageId = z.string().regex(/^[0-9a-f]{64}$/, '请选择已上传的参考图')
export const PresetImages = z
  .array(imageId)
  .max(PRESET_IMAGE_LIMIT, '每个预设最多添加 4 张参考图')
  .refine((ids) => new Set(ids).size === ids.length, '参考图不能重复')

export const DIRECTION_KEYS = [
  'cameraAngle',
  'lighting',
  'palette',
  'emotion',
  'body',
  'lens',
  'focal',
  'aperture',
  'cameraMotion',
] as const
export const DirectionImages = z.partialRecord(z.enum(DIRECTION_KEYS), PresetImages)
export type DirectionImages = z.infer<typeof DirectionImages>

/** 分镜展开时保留全片画风与各项镜头设定的来源。最多 12 个分段各带一组运镜图片。 */
export const PLAN_IMAGE_KEYS = ['style', ...DIRECTION_KEYS] as const
export type PlanImageKey = (typeof PLAN_IMAGE_KEYS)[number]
export const PlanImages = z
  .partialRecord(z.enum(PLAN_IMAGE_KEYS), z.array(imageId).max(12 * PRESET_IMAGE_LIMIT))
  .refine((value) =>
    PLAN_IMAGE_KEYS.every(
      (key) => key === 'cameraMotion' || (value[key]?.length ?? 0) <= PRESET_IMAGE_LIMIT,
    ),
  )
export type PlanImages = z.infer<typeof PlanImages>

export function presetImagesOf(value: unknown) {
  return value == null ? undefined : PresetImages.safeParse(value).data
}

export function samePresetImages(a?: readonly string[], b?: readonly string[]) {
  return (a?.length ?? 0) === (b?.length ?? 0) && (!a || a.every((id, i) => id === b?.[i]))
}
