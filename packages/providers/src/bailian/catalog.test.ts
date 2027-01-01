import { describe, expect, it } from 'vite-plus/test'
import { domainAllowed } from '@plein/plugin-sdk'
import { fakeContext } from '../testing'
import { bailianPlugin, bailianProvider } from './index'

describe('百炼目录', () => {
  const ids = bailianProvider.models.map((model) => model.id)

  it('不含只能走专用操作的模型', () => {
    for (const id of [
      'qwen-audio-3.1-asr-flash-filetrans',
      'qwen-audio-3.1-tts-next',
      'wan2.2-s2v',
      'happyhorse-1.0-video-edit',
    ]) {
      expect(ids).not.toContain(id)
    }
  })

  // 域名取自各接口文档的返回示例；漏掉任何一个，计费完成后都下载不到结果
  it.each([
    'v4-fdl.kechuangai.com',
    'p4-fdl.klingai.com',
    'media.pixverseai.cn',
    'prod-ss-vidu.s3.cn-northwest-1.amazonaws.com.cn',
    'xxx.oss-cn-shanghai.aliyuncs.com',
    'dashscope-result-bj.oss-cn-beijing.aliyuncs.com',
  ])('允许从 %s 下载生成结果', (host) => {
    expect(domainAllowed(bailianPlugin.plugin.manifest.permissions.network, host)).toBe(true)
  })

  it('标明研发厂商，供选择器分组', () => {
    const vendorOf = (id: string) => bailianProvider.models.find((model) => model.id === id)?.vendor
    expect(vendorOf('qwen-image-3.0-pro')).toBe('千问')
    expect(vendorOf('kling/kling-v4-image-generation')).toBe('可灵')
    expect(vendorOf('MiniMax/MiniMax-H3')).toBe('MiniMax')
  })

  it('保留可用的对话、图片、视频与语音模型', () => {
    expect(ids).toEqual(
      expect.arrayContaining([
        'qwen3-tts-flash',
        'cosyvoice-v3.5-plus',
        'qwen-image-3.0-pro',
        'qwen-image-3.5',
        'wanx2.1-imageedit',
        'qwen3-asr-flash',
        'qwen-audio-3.1-asr-flash',
        'qwen-audio-4-tts',
        'qwen-audio-4-asr',
      ]),
    )
  })

  it('只启用百炼时，配音默认模型取平台声明的默认，不填音色也能提交', async () => {
    const model = bailianProvider.modelCatalog!.defaultFor('audio.speech')!
    expect(ids).toContain(model)
    const { ctx, body } = fakeContext(bailianProvider, [
      { output: { audio: { url: 'https://result.oss-cn-beijing.aliyuncs.com/a.wav' } } },
    ])
    await bailianProvider.submit(
      { capability: 'audio.speech', model, input: { text: '你好' } },
      ctx,
    )
    expect(body().model).toBe(model)
    expect(JSON.stringify(body())).toMatch(/"voice":"[^"]+"/)
  })

  it('设置里的默认音色只用于列出它的模型', async () => {
    const { ctx, body } = fakeContext(bailianProvider, [
      { output: { audio: { url: 'https://result.oss-cn-beijing.aliyuncs.com/a.wav' } } },
    ])
    ctx.settings.voice = 'Serena'
    await bailianProvider.submit(
      { capability: 'audio.speech', model: 'qwen3-tts-flash', input: { text: '你好' } },
      ctx,
    )
    expect(body().input.voice).toBe('Serena')
  })
})
