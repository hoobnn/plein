import { Readable } from 'node:stream'
import { connect, createElement, setParams } from '@plein/doc'
import { bailianProvider } from '@plein/providers'
import { sineWav } from '@plein/providers/testing'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { addNode, bootServer, createCanvas, until } from '../testing'

afterEach(() => vi.restoreAllMocks())

it('平台默认音色参与预览、冻结和缓存，显式音色保持不变', async () => {
  const { server } = await bootServer()
  const { id, doc } = await createCanvas(server)
  const model = 'minimax/api:speech-2.8-hd'
  const setDefault = (voice: string) =>
    server.plugins.configs.update('minimax/api', {
      enabled: true,
      secrets: { MINIMAX_API_KEY: 'test' },
      settings: { voice },
    })
  const sent: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (req) => {
    const body = (await (req as Request).json()) as { voice_setting: { voice_id: string } }
    sent.push(body.voice_setting.voice_id)
    return Response.json({ data: { audio: Buffer.from(sineWav(0.1)).toString('hex') } })
  })
  setDefault('male-qn-qingse')
  const node = addNode(doc, 'plein/speech', { params: { model, text: '你好' } })
  const explicit = addNode(doc, 'plein/speech', {
    params: {
      model,
      text: '你好',
      voice: {
        provider: 'minimax/api',
        voiceId: 'male-qn-qingse',
      },
    },
  })
  const preview = (node: string) => server.runs.preview(id, node, 'local')
  const first = await preview(node)
  expect(first.voice?.voiceId).toBe('male-qn-qingse')
  const explicitHash = (await preview(explicit)).inputHash
  const run = server.runs.start(id, node, 'local')
  expect(await server.runs.wait(run)).toBe('succeeded')
  await until(() => !server.runs.isRunning(id, node))
  expect(JSON.parse(server.runs.store.get(run)!.frozen!).params.voice).toEqual(first.voice)
  setDefault('female-shaonv')
  expect((await preview(node)).inputHash).not.toBe(first.inputHash)
  expect((await preview(explicit)).inputHash).toBe(explicitHash)
  const { groupId } = server.runs.runFlow(id, node, 'local', { scope: 'upstream', force: false })
  await until(() => server.runs.groupState(groupId, 'local')?.status === 'done')
  expect(sent).toEqual(['male-qn-qingse', 'female-shaonv'])
  expect(doc.get(node)?.params?.voice).toBeUndefined()
})

it('百炼按模型选择默认音色，预检拦截无默认值的空音色和未选类型的长图', async () => {
  const { server } = await bootServer()
  server.plugins.configs.update('aliyun/bailian', {
    enabled: true,
    secrets: { DASHSCOPE_API_KEY: 'test' },
  })
  const { id, doc } = await createCanvas(server)
  const preview = (node: string) => server.runs.preview(id, node, 'local')
  for (const spec of bailianProvider.models.filter((m) =>
    m.capabilities.includes('audio.speech'),
  )) {
    const node = addNode(doc, 'plein/speech', {
      params: { model: 'aliyun/bailian:' + spec.id, text: '你好' },
    })
    const p = await preview(node)
    if (spec.limits?.speech?.defaultVoice) {
      expect(p.status).toBe('ready')
      expect(p.voice?.voiceId).toBe(spec.limits.speech.defaultVoice)
    } else {
      expect(p.status).toBe('blocked')
      expect(p.blocked.some((b) => b.message.includes('音色'))).toBe(true)
    }
  }
  const speech = addNode(doc, 'plein/speech', {
    params: {
      model: 'aliyun/bailian:cosyvoice-v3-plus',
      text: '你好',
      voice: {
        provider: 'aliyun/bailian',
        voiceId: 'voice-id',
      },
    },
  })
  expect((await preview(speech)).status).toBe('ready')
  const model = 'aliyun/bailian:kling/kling-v4-long-image-generation'
  const image = addNode(doc, 'plein/image', { params: { model, prompt: '长图' } })
  expect((await preview(image)).blocked[0]?.message).toContain('长图类型')
  setParams(doc, image, { options: { [model]: { skill: 'webpage' } } })
  expect((await preview(image)).status).toBe('ready')
})

it('语言参数仅在不支持的音频理解模型上阻断，清空或换回识别模型即可运行', async () => {
  const { server } = await bootServer()
  server.plugins.configs.update('aliyun/bailian', {
    enabled: true,
    secrets: { DASHSCOPE_API_KEY: 'test' },
  })
  const { id, doc } = await createCanvas(server)
  const audio = await server.assets.ingest('local', Readable.from([Buffer.from(sineWav(1))]), {
    name: 'voice.wav',
    mime: 'audio/wav',
  })
  const source = createElement(doc, { kind: 'audio', assetId: audio.id, x: 0, y: 0, w: 200, h: 80 })
  const node = addNode(doc, 'plein/transcribe', {
    params: {
      model: 'aliyun/bailian:qwen-audio-3.1-understanding',
      language: 'zh',
    },
  })
  connect(doc, [source, 'audio'], [node, 'audio'])
  const preview = () => server.runs.preview(id, node, 'local')
  expect((await preview()).blocked[0]?.message).toContain('清空「语言」')
  setParams(doc, node, { language: '' })
  expect((await preview()).status).toBe('ready')
  setParams(doc, node, { model: 'aliyun/bailian:qwen3-asr-flash', language: 'zh' })
  expect((await preview()).status).toBe('ready')
})
