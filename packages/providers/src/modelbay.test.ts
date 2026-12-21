import type { ProviderDefinition } from '@plein/plugin-sdk'
import { describe, expect, it } from 'vite-plus/test'
import * as providers from './index'
import { channels } from './modelbay'

/** 不接入的渠道要写明原因，避免 modelbay 新增平台后这里没人处理。 */
const EXCLUDED: Record<string, string> = {
  'openai-compatible': '自填地址和模型没有可核对的参数声明，Plein 不提供自定义平台',
}

const CHANNELS: Record<string, Pick<ProviderDefinition, 'id' | 'models' | 'modelCatalog'>> = {
  ark: providers.arkProvider,
  'ark-plan': providers.arkPlanProvider,
  minimax: providers.minimaxProvider,
  bailian: providers.bailianProvider,
  'bailian-plan': providers.bailianPlanPlugin.providers![0]!,
  'qwen-plan': providers.qwenPlanPlugin.providers![0]!,
  'doubao-speech': providers.doubaoProvider,
  openai: providers.openaiProvider,
  deepseek: providers.deepseekProvider,
}

describe('modelbay 渠道覆盖', () => {
  it('每个渠道要么已接入，要么写明不接入的原因', () => {
    expect([...Object.keys(CHANNELS), ...Object.keys(EXCLUDED)].toSorted()).toEqual(
      channels.toSorted(),
    )
  })

  it('平台有可选模型的能力都有默认模型，且默认模型可选', () => {
    const problems: string[] = []
    for (const provider of Object.values(CHANNELS)) {
      const models = provider.models.filter((model) => !model.deprecated && !model.agentOnly)
      for (const capability of new Set(models.flatMap((model) => model.capabilities))) {
        const id = provider.modelCatalog!.defaultFor(capability)
        if (!models.some((model) => model.id === id && model.capabilities.includes(capability)))
          problems.push(`${provider.id} ${capability}: ${id}`)
      }
    }
    expect(problems).toEqual([])
  })

  it('内置平台的插件版本保持不变：它参与缓存键，改动会让已有结果重新计费', () => {
    const versions = Object.values(providers)
      .flatMap((item) => ('plugin' in item ? [item.plugin.manifest] : []))
      .map((manifest) => [manifest.id, manifest.version])
    expect(Object.fromEntries(versions)).toMatchObject({
      'minimax/api': '0.1.0',
      'doubao/speech': '0.1.0',
      'aliyun/bailian': '0.1.0',
      'aliyun/bailian-plan': '0.1.0',
      'aliyun/qwen-plan': '0.1.0',
      'volc/ark': '0.1.0',
      'volc/ark-plan': '0.1.0',
      'openai/api': '0.1.3',
    })
  })
})
