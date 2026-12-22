import { domainAllowed } from '@plein/plugin-sdk'
import { describe, expect, it } from 'vite-plus/test'
import {
  arkPlanPlugin,
  arkPlugin,
  bailianPlugin,
  deepseekPlugin,
  doubaoPlugin,
  minimaxPlugin,
  mockProvider,
  openaiPlugin,
} from './index'

describe('内置平台插件的权限声明', () => {
  it('开发对话模型声明可返回结构化 JSON', () => {
    const chatModels = mockProvider.models.filter((model) =>
      model.capabilities.includes('text.chat'),
    )
    expect(chatModels.map((model) => model.id)).toEqual(['agent', 'agent-vision', 'chat'])
    for (const model of chatModels) expect(model.features).toContain('structured')
  })

  it.each([
    ['DeepSeek', deepseekPlugin, ['DEEPSEEK_API_KEY'], ['deepseek.com'], ['api.deepseek.com']],
    ['OpenAI', openaiPlugin, ['OPENAI_API_KEY'], ['openai.com'], ['api.openai.com']],
    [
      '火山方舟',
      arkPlugin,
      ['ARK_API_KEY', 'ARK_TOS_ACCESS_KEY', 'ARK_TOS_SECRET_KEY'],
      ['volces.com', 'byteimg.com', 'ibytedtos.com', 'byteicdn.com'],
      ['ark.cn-beijing.volces.com', 'test-bucket.tos-cn-beijing.volces.com'],
    ],
    [
      '火山方舟 Agent Plan',
      arkPlanPlugin,
      [
        'ARK_AGENT_PLAN_API_KEY',
        'ARK_PLAN_ACCESS_KEY',
        'ARK_PLAN_SECRET_KEY',
        'ARK_TOS_ACCESS_KEY',
        'ARK_TOS_SECRET_KEY',
      ],
      [
        'volces.com',
        'byteimg.com',
        'ibytedtos.com',
        'byteicdn.com',
        'bytedance.com',
        'volcengineapi.com',
      ],
      [
        'ark.cn-beijing.volces.com',
        'test-bucket.tos-cn-beijing.volces.com',
        'openspeech.bytedance.com',
        'ark.cn-beijing.volcengineapi.com',
      ],
    ],
    [
      '百炼',
      bailianPlugin,
      ['DASHSCOPE_API_KEY'],
      [
        'aliyuncs.com',
        'klingai.com',
        'kechuangai.com',
        'pixverseai.cn',
        'prod-ss-vidu.s3.cn-northwest-1.amazonaws.com.cn',
      ],
      ['dashscope.aliyuncs.com', 'dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com'],
    ],
    [
      '豆包语音',
      doubaoPlugin,
      ['VOLC_SPEECH_API_KEY', 'VOLC_SPEECH_APP_ID', 'VOLC_SPEECH_ACCESS_KEY'],
      ['bytedance.com', 'bytespeech.com', 'volces.com'],
      [
        'openspeech.bytedance.com',
        'voice.cn-beijing.volces.com',
        'lf6-lab-speech-tt-sign.bytespeech.com',
      ],
    ],
    [
      'MiniMax',
      minimaxPlugin,
      ['MINIMAX_API_KEY'],
      ['minimax.cn', 'minimax.io', 'minimax.chat', 'minimaxi.com', 'hailuoai.com', 'aliyuncs.com'],
      ['api.minimax.cn', 'api.minimax.io', 'cdn.hailuoai.com'],
    ],
  ])('%s 只申请自家密钥、只读资产，网络只在平台域名内', (_, plugin, secrets, vendors, reach) => {
    const { permissions } = plugin.plugin.manifest
    expect(permissions.secrets).toEqual(secrets)
    expect(permissions.assets).toBe('read')
    for (const entry of permissions.network) {
      const host = entry.replace(/^\*\./, '')
      expect(
        vendors.some((d) => host === d || host.endsWith(`.${d}`)),
        entry,
      ).toBe(true)
    }
    for (const host of reach) expect(domainAllowed(permissions.network, host), host).toBe(true)
  })
})
