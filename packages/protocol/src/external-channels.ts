import { ExternalPlatform } from './external-canvas'

/** 渠道 ID 用于已有绑定与请求，界面展示名、打开方式和能力独立维护。 */
interface CanvasChannel {
  label: string
  brand: string
  placeholder: string
  open(target: string): string
  spaceLabel?: string
  upload: 'project' | 'space' | false
  publish: boolean
}

export const canvasChannels: Record<ExternalPlatform, CanvasChannel> = {
  'jimeng-canvas': {
    label: '即梦全能画布',
    brand: '即梦',
    placeholder: '粘贴画布链接或项目 UUID',
    open: (id) => 'https://jimeng.jianying.com/ai-tool/ai-canvas/' + encodeURIComponent(id),
    upload: 'project',
    publish: true,
  },
  'jimeng-novel': {
    label: '即梦短剧画布',
    brand: '即梦',
    placeholder: '粘贴短剧链接或数字项目 ID',
    open: (id) =>
      'https://jimeng.jianying.com/novel/detail/canvas?projectId=' +
      encodeURIComponent(id.split('/').at(-1)!),
    spaceLabel: '短剧空间',
    upload: 'space',
    publish: false,
  },
}
export const channelOptions = ExternalPlatform.options.map((value) => ({
  value,
  label: canvasChannels[value].label,
}))
export const uploadChannels = channelOptions.filter(({ value }) => canvasChannels[value].upload)
