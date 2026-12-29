import { STYLE_PRESETS } from '@plein/nodes'
import { usePresets } from '../presets/catalog'

export const LOOK_GROUPS = ['我的预设', '实拍', '动画与绘画'] as const
const groups = new Map<string, string>(STYLE_PRESETS.map((p) => [p.id, p.group]))

/** 用固定 id 保留默认项、分组和色样，用户可改名或改写描述。 */
export function useLooks() {
  return usePresets()
    .filter((p) => p.kind === 'style')
    .map((p) => ({
      id: p.id,
      group: groups.get(p.id) ?? '我的预设',
      label: p.title,
      value: p.template,
      tone: p.colors,
      images: p.images,
    }))
}
