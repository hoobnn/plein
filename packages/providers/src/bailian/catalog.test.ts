import { describe, expect, it } from 'vite-plus/test'
import { fakeContext } from '../testing'
import { bailianProvider } from './index'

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

  it('保留可用的对话、图片、视频与语音模型', () => {
    expect(ids).toEqual(
      expect.arrayContaining([
        'qwen3-tts-flash',
        'cosyvoice-v3.5-plus',
        'qwen-image-3.0-pro',
        'wanx2.1-imageedit',
        'qwen3-asr-flash',
        'qwen-audio-3.1-asr-flash',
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
