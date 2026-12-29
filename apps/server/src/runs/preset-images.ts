import type { AppliedImage } from '@plein/nodes'
import type { NodeDefinition, PortValue } from '@plein/plugin-sdk'
import type { InputIssue, InputUnsentReference } from '@plein/protocol'
import type { PluginHost } from '../plugins/host'

/** 手动连线、续镜和 @ 引用先占位，再按选用时的顺序补充预设图片。永不占用首尾帧。 */
export async function includePresetImages({
  host,
  ownerId,
  def,
  images,
  referenceMode,
  inputs,
  limit,
  vision,
  notices,
  blocked,
}: {
  host: PluginHost
  ownerId: string
  def: NodeDefinition
  images: readonly AppliedImage[]
  referenceMode: boolean
  inputs: Record<string, PortValue[]>
  limit?: number
  vision: boolean
  notices: InputIssue[]
  blocked: InputIssue[]
}) {
  const sent = new Map<string, AppliedImage>()
  const unsent: InputUnsentReference[] = []
  const port = def.capability === 'image.generate' ? 'references' : 'images'
  if (!def.inputs.some((p) => p.type === 'image' && p.id === port)) return { sent, unsent }
  const unsupported =
    def.capability === 'video.generate' && !referenceMode
      ? '请切换到多模态参考模式，预设图片不会用作首尾帧'
      : def.capability === 'text.chat' && !vision
        ? '当前对话模型不支持看图'
        : limit === 0
          ? '当前模型不支持参考图'
          : ''
  const existing = inputs[port] ?? []
  const existingIds = new Set(
    existing.flatMap((v) => (v.type === 'image' && 'assetId' in v ? [v.assetId] : [])),
  )
  const extra: PortValue[] = []
  // 与 @ 参考一样校验原件。只有实际占用参考位的图片需要读取文件。
  const available = async (assetId: string) => {
    if (!host.hasPresetImage(ownerId, assetId)) return false
    try {
      await host.verifyAsset(ownerId, assetId)
      return true
    } catch {
      return false
    }
  }
  for (const image of images) {
    const { assetId, name } = image
    if (unsupported) {
      unsent.push({
        name,
        assetId,
        reason: 'unsupported',
        message: unsupported,
        origins: ['preset'],
      })
    } else if (existingIds.has(assetId)) {
      // 已经以手动输入或主体身份送入时，既不重复占位，也不覆盖它的用途。
      continue
    } else if (limit !== undefined && existing.length + extra.length >= limit) {
      unsent.push({
        name,
        assetId,
        reason: 'over_limit',
        message: '已达到模型参考图上限（' + limit + ' 张）',
        origins: ['preset'],
      })
    } else if (!(await available(assetId))) {
      const message = '「' + name + '」的图片已不可用，请移除或重新上传'
      unsent.push({ name, assetId, reason: 'no_image', message, origins: ['preset'] })
      blocked.push({ code: 'prepare_failed', message })
    } else {
      extra.push({ type: 'image', kind: 'image', assetId })
      sent.set(assetId, image)
    }
  }
  if (extra.length) inputs[port] = [...existing, ...extra]
  if (unsupported) notices.push({ code: 'unsupported_refs', message: unsupported })
  const overflow = unsent.filter((item) => item.reason === 'over_limit')
  if (overflow.length)
    notices.push({
      code: 'optional_dropped',
      message: '达到参考图上限，未送入 ' + overflow.length + ' 张预设图片',
    })
  return { sent, unsent }
}
