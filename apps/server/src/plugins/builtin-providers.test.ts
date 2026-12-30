import type { Capability, CapabilityInput, ModelSpec } from '@plein/plugin-sdk'
import { beforeAll, describe, expect, it, vi } from 'vite-plus/test'
import { startTestServer, tempDir } from '../testing'
import { builtinProviders } from './builtin-providers'
import { ProviderConfigStore } from './config-store'
import { PluginHost } from './host'
import { PluginRegistry } from './registry'

/** 不带素材就能提交的能力。需要图片、音频文件的能力在各平台包里单独测。 */
const INPUTS: { [C in Capability]?: CapabilityInput<C> } = {
  'text.chat': { messages: [{ role: 'user', content: '你好' }] },
  'image.generate': { prompt: '一只猫' },
  'video.generate': { prompt: '一只猫在跑' },
  'audio.speech': { text: '你好' },
  'audio.music': { prompt: '轻快的钢琴' },
  'audio.sfx': { prompt: '雨声' },
}

/** 必须由用户选择、没有默认值的模型选项。 */
const REQUIRED_OPTIONS: Record<string, Record<string, unknown>> = {
  'kling/kling-v4-long-image-generation': { skill: 'webpage' },
}

/** 只在业务空间专属域名提供的模型。其他模型仍按默认域名检查。 */
const WORKSPACE_MODELS = ['happyshrimp-2.0']

/** 没有默认音色的模型要指定音色：列了系统音色的取第一个，其余按复刻音色提交。 */
const inputFor = (capability: Capability, model: ModelSpec) => ({
  ...INPUTS[capability],
  ...(capability === 'audio.speech' && !model.limits?.speech?.defaultVoice
    ? { voice: model.voices?.[0]?.id ?? 'S_test0001' }
    : {}),
  ...(REQUIRED_OPTIONS[model.id] ? { extra: REQUIRED_OPTIONS[model.id] } : {}),
})

const submittable = (model: ModelSpec, capability: Capability) =>
  capability in INPUTS &&
  !model.deprecated &&
  (capability !== 'video.generate' || (model.limits?.videoModes ?? ['text']).includes('text'))

describe('内置平台经宿主沙箱提交', () => {
  let assets: Awaited<ReturnType<typeof startTestServer>>['server']['assets']
  beforeAll(async () => {
    assets = (await startTestServer()).server.assets
  })

  const plugins = builtinProviders(false).filter((plugin) =>
    plugin.providers?.some((provider) => provider.modelCatalog),
  )

  it.each(plugins.map((plugin) => [plugin.plugin.manifest.id, plugin] as const))(
    '%s 的每个模型都能发出请求，不会被域名或密钥权限拦下',
    async (id, plugin) => {
      const configs = new ProviderConfigStore(tempDir())
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: { code: 'InvalidParameter', message: 'stop' } }, { status: 400 }),
      )
      const host = new PluginHost(new PluginRegistry(), configs, assets, { fetch })
      host.load([plugin], true)
      const def = plugin.providers!.find((provider) => provider.id === id)!
      const names = def.credentialAlternatives?.[0] ?? def.secrets.map((secret) => secret.name)
      configs.update(id, {
        enabled: true,
        secrets: Object.fromEntries(names.map((name) => [name, 'test-key'])),
      })
      const blocked: string[] = []
      let submitted = 0
      for (const model of def.models)
        for (const capability of model.capabilities.filter((item) => submittable(model, item))) {
          fetch.mockClear()
          if (id === 'aliyun/bailian')
            configs.update(id, {
              settings: { workspaceId: WORKSPACE_MODELS.includes(model.id) ? 'ws-test' : '' },
            })
          const error = await host
            .call(capability, `${id}:${model.id}`, inputFor(capability, model) as never, {
              ownerId: 'local',
              usage: 'agent',
            })
            .then(() => undefined)
            .catch((err: Error) => err)
          submitted++
          if (!fetch.mock.calls.length) blocked.push(`${model.id} ${capability}: ${error?.message}`)
        }
      expect(blocked).toEqual([])
      expect(submitted).toBeGreaterThan(0)
    },
  )
})
