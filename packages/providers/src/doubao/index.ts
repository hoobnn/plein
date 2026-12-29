import {
  CLONE_SAMPLE,
  cloneVoice,
  designVoice,
  voiceStatus,
  headers,
  speechSettings as modelbaySpeechSettings,
  TTS_VOICES,
} from 'modelbay/doubao-speech'
import { adapterToProvider, providerPlugin, toAdapterContext } from '../bridge'
import { channelAdapter } from '../modelbay'

/** 设置表单只有音色、格式、采样率；语速是单次请求参数，不在设置里暴露。 */
export const speechSettings = modelbaySpeechSettings.omit({ speed: true })

export { TTS_VOICES }

/** 请求构造、流式音频解码、复刻与设计、错误归类都在 modelbay；这里只留宿主侧的设置、密钥与表单元数据。 */
const adapter = channelAdapter('doubao-speech')
const secrets = ['VOLC_SPEECH_API_KEY', 'VOLC_SPEECH_APP_ID', 'VOLC_SPEECH_ACCESS_KEY']

/** 设置页显示的人读标题；变量名只用来存取密钥 */
const SECRET_TITLES: Record<string, string> = {
  VOLC_SPEECH_API_KEY: 'API Key',
  VOLC_SPEECH_APP_ID: 'APP ID（旧版鉴权）',
  VOLC_SPEECH_ACCESS_KEY: 'Access Key（旧版鉴权）',
}

export const doubaoProvider = adapterToProvider(adapter, {
  testScope: 'configuration',
  id: 'doubao/speech',
  title: '豆包语音',
  description: '语音合成、Seed Audio 音乐与音效、录音文件极速识别；测试仅检查本地配置',
  docsUrl: 'https://console.volcengine.com/speech/new/setting/apikeys?projectName=default',
  settings: speechSettings,
  defaultSpeechVoice(model, { voice }) {
    // 复刻模型须在节点上明确选择音色。3.0 遇到旧版预置音色时使用本模型的默认值。
    if (model.id.startsWith('seed-icl-')) return
    const fallback = model.limits?.speech?.defaultVoice
    return fallback && TTS_VOICES.some((preset) => preset.id === voice) ? fallback : voice
  },
  secrets: secrets.map((name) => ({
    name,
    title: SECRET_TITLES[name] ?? name,
    required: false,
  })),
  credentialAlternatives: [
    ['VOLC_SPEECH_API_KEY'],
    ['VOLC_SPEECH_APP_ID', 'VOLC_SPEECH_ACCESS_KEY'],
  ],
  channel: 'doubao-speech',
  async test(ctx) {
    headers(toAdapterContext(ctx))
    ctx.log('本地配置检查通过；未调用计费接口，尚未验证远端密钥、模型权限或网络')
  },
  // 按声音复刻 V3 接口对接（/api/v3/tts/voice_clone、/api/v3/tts/get_voice），尚未真机验证
  voiceClone: {
    voiceId: 'slot',
    customId: true,
    hint: '先在火山引擎控制台开通声音复刻，填分配的 S_ 音色 ID。样本建议 14–30 秒以改善效果，短音频可提交，由平台判定；单人清晰、无背景音乐，WAV / MP3 / OGG / M4A / AAC，10 MB 以内；预付费槽位消耗训练次数；后付费自定义音色首次正式合成会转正计费，转正后不可再复刻，未合成的音色 7 天后删除',
    sample: CLONE_SAMPLE,
    clone: (input, ctx) => cloneVoice(input, toAdapterContext(ctx)),
    status: (voiceId, ctx) => voiceStatus(voiceId, toAdapterContext(ctx)),
  },
  voiceDesign: {
    voiceId: 'slot',
    hint: '使用控制台购买的 S_ 音色槽位；文字描述或角色图片生成音色，图片优先。会消耗该槽位的设计次数，重复使用同一槽位会覆盖原音色。',
    maxPromptLength: 200,
    maxPreviewLength: 300,
    image: true,
    design: (input, ctx) => designVoice(input, toAdapterContext(ctx)),
  },
})

export const doubaoPlugin = providerPlugin(doubaoProvider, [
  'openspeech.bytedance.com',
  // 语音合成 3.0 的独立接口
  'voice.cn-beijing.volces.com',
  '*.bytespeech.com',
])
