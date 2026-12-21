/**
 * 远端模型列表的合并规则、缓存与宿主集成。
 * 传输层契约在 packages/providers 里测，这里关心合并、缓存上下文、代次保护与提交链路。
 */
import { join } from 'node:path'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { Catalog } from '@plein/protocol'
import {
  definePlugin,
  defineProvider,
  PLUGIN_API_VERSION,
  type ProviderRequest,
  type RemoteModel,
  type ServerPluginDefinition,
} from '@plein/plugin-sdk'
import { describe, expect, it, vi } from 'vite-plus/test'
import { z } from 'zod'
import { bootServer, request, until } from '../testing'
import { compareRemoteModels, RemoteModelCache } from './remote-models'

const builtin = [
  { id: 'known', title: '已知对话', capabilities: ['text.chat' as const] },
  { id: 'known-image', title: '已知图片', capabilities: ['image.generate' as const] },
]

describe('平台列表只核对 SDK 声明', () => {
  const scope = ['text.chat' as const]

  it('只在覆盖范围内标记缺失，列表中的能力和名称不覆盖声明', () => {
    const { models, unmatched } = compareRemoteModels(
      builtin,
      [
        { id: 'known', kind: 'image', name: '错名', features: ['tools'] },
        { id: 'new', kind: 'llm' },
        { id: 'new' },
        { id: 'brand-new-video', kind: 'video' },
      ],
      scope,
    )
    expect(models).toEqual([{ ...builtin[0], remote: 'available' }, builtin[1]])
    expect(unmatched).toEqual(['new', 'brand-new-video'])
    expect(compareRemoteModels(builtin, [], scope).models).toEqual([
      { ...builtin[0], remote: 'unlisted' },
      builtin[1],
    ])
  })

  it('没拉取过时不加任何标记', () => {
    expect(compareRemoteModels(builtin, undefined, scope)).toEqual({
      models: builtin,
      unmatched: [],
    })
  })
})

describe('缓存', () => {
  it('TTL 内 fresh、过期 stale、密钥或设置变化后 idle', () => {
    let now = 1_000_000
    const cache = new RemoteModelCache('', 24 * 60 * 60 * 1000, () => now)
    cache.record('p', 'fp-a', '{"region":"cn"}', [{ id: 'm1' }])
    expect(cache.status('p', 'fp-a', '{"region":"cn"}')).toMatchObject({
      status: 'fresh',
      fetchedAt: 1_000_000,
    })
    now += 24 * 60 * 60 * 1000 - 1
    expect(cache.status('p', 'fp-a', '{"region":"cn"}').status).toBe('fresh')
    now += 1
    expect(cache.status('p', 'fp-a', '{"region":"cn"}').status).toBe('stale')
    // 换密钥：旧列表不可见
    expect(cache.status('p', 'fp-b', '{"region":"cn"}')).toEqual({
      fetchedAt: null,
      status: 'idle',
    })
    expect(cache.models('p', 'fp-b', '{"region":"cn"}')).toBeUndefined()
    // 换设置（如地域）：同样不可见
    expect(cache.models('p', 'fp-a', '{"region":"global"}')).toBeUndefined()
  })

  it('失败的拉取保留上一次成功列表，错误保留到新鲜期内', () => {
    let now = 1_000_000
    const cache = new RemoteModelCache('', 24 * 60 * 60 * 1000, () => now)
    cache.record('p', 'fp-a', '', [{ id: 'm1' }])
    cache.record('p', 'fp-a', '', [], '网络失败')
    expect(cache.models('p', 'fp-a', '')).toEqual([{ id: 'm1' }])
    expect(cache.status('p', 'fp-a', '')).toMatchObject({ status: 'fresh', error: '网络失败' })
    // 换了上下文再失败：没有可信列表，不返回数据（避免全部标成 unlisted），错误仍显示
    cache.record('p', 'fp-b', '', [], '缺少密钥')
    expect(cache.models('p', 'fp-b', '')).toBeUndefined()
    expect(cache.status('p', 'fp-b', '')).toMatchObject({ status: 'fresh', error: '缺少密钥' })
  })

  it('空目录只留内存；有目录时原子落盘（0600）并可在重载后读回', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plein-remote-'))
    const first = new RemoteModelCache(dir)
    first.record('p', 'fp-a', '', [{ id: 'm1' }])
    const file = join(dir, 'remote-models.json')
    expect(existsSync(file)).toBe(true)
    expect(existsSync(`${file}.tmp`)).toBe(false)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(new RemoteModelCache(dir).models('p', 'fp-a', '')).toEqual([{ id: 'm1' }])
    first.invalidate('p')
    expect(JSON.parse(readFileSync(file, 'utf8'))['p']).toBeUndefined()
  })

  it('损坏的缓存文件按空缓存处理，不影响重新写入', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plein-remote-'))
    const file = join(dir, 'remote-models.json')
    writeFileSync(file, '{ 不是 JSON', { mode: 0o600 })
    const cache = new RemoteModelCache(dir)
    expect(cache.status('p', 'fp-a', '')).toEqual({ fetchedAt: null, status: 'idle' })
    cache.record('p', 'fp-a', '', [{ id: 'm1' }])
    expect(new RemoteModelCache(dir).models('p', 'fp-a', '')).toEqual([{ id: 'm1' }])
  })
})

/** 带远端列表的假平台：pull 可指定成功或失败；submit 记录收到的请求 */
function remotePlugin(
  pull: () => Promise<RemoteModel[]>,
  over: { scope?: ('text.chat' | 'image.generate')[]; settingsKeys?: string[] } = {},
): ServerPluginDefinition {
  const provider = defineProvider({
    id: 'acme/remote',
    title: '远端列表',
    settings: z.object({ region: z.string().default('cn') }),
    secrets: [{ name: 'KEY', title: 'Key', required: true }],
    models: builtin,
    remoteModelsScope: over.scope ?? ['text.chat'],
    remoteModelsSettings: over.settingsKeys ?? ['region'],
    listRemoteModels: pull,
    submit: async (req: ProviderRequest) => ({
      state: 'succeeded' as const,
      outputs: [{ type: 'text' as const, text: req.model }],
    }),
  })
  return {
    plugin: definePlugin({
      manifest: {
        id: 'acme/test',
        version: '0.1.0',
        name: '远端列表测试',
        engines: { plein: `^${PLUGIN_API_VERSION}` },
        contributes: { providers: ['acme/remote'] },
        permissions: { network: [], secrets: ['KEY'] },
      },
    }),
    providers: [provider],
    executors: [],
    capabilities: [],
  }
}

async function booted(
  pull: () => Promise<RemoteModel[]>,
  over: { scope?: ('text.chat' | 'image.generate')[]; settingsKeys?: string[] } = {},
) {
  const { server, dataDir } = await bootServer()
  server.plugins.load([remotePlugin(pull, over)], true)
  server.plugins.configs.addCredential('acme/remote', '默认', { KEY: 'k' })
  server.plugins.configs.update('acme/remote', { enabled: true })
  const catalog = async (): Promise<Catalog> =>
    (await (await request(server, '/api/catalog')).json()) as Catalog
  return { server, dataDir, host: server.plugins, catalog }
}

describe('宿主集成', () => {
  it('没拉取过：状态 idle，目录条目不带远端标记', async () => {
    const { catalog } = await booted(async () => [])
    const info = (await catalog()).providers.find((p) => p.id === 'acme/remote')
    expect(info?.remoteModels).toEqual({ fetchedAt: null, status: 'idle' })
    expect(info?.models.every((m) => m.remote === undefined)).toBe(true)
  })

  it('刷新成功：状态 fresh，仅标记已收录模型，不扩充声明', async () => {
    const { server, catalog } = await booted(async () => [{ id: 'known' }, { id: 'brand-new' }])
    const res = await request(server, '/api/providers/acme/remote/remote-models/refresh', {
      method: 'POST',
    })
    expect(res.status).toBe(200)
    const status = (await res.json()) as { status: string; fetchedAt: number }
    expect(status.status).toBe('fresh')
    const info = (await catalog()).providers.find((p) => p.id === 'acme/remote')
    expect(info?.remoteModels?.status).toBe('fresh')
    expect(info?.models.find((m) => m.id === 'known')?.remote).toBe('available')
    expect(info?.models.map((m) => m.id)).toEqual(['known', 'known-image'])
  })

  it('刷新失败：目录不受影响，错误记入状态', async () => {
    const { server, catalog } = await booted(async () => {
      throw new Error('平台 502')
    })
    const res = await request(server, '/api/providers/acme/remote/remote-models/refresh', {
      method: 'POST',
    })
    const status = (await res.json()) as { status: string; error?: string }
    expect(status.error).toContain('平台 502')
    const info = (await catalog()).providers.find((p) => p.id === 'acme/remote')
    expect(info?.models).toEqual(builtin)
    expect(info?.models.every((m) => m.remote === undefined)).toBe(true)
  })

  it('未实现拉取的平台：刷新返回 not_supported，目录没有远端状态', async () => {
    const { server, catalog } = await booted(async () => [])
    const res = await request(server, '/api/providers/plein/mock/remote-models/refresh', {
      method: 'POST',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('not_supported')
    expect(
      (await catalog()).providers.find((p) => p.id === 'plein/mock')?.remoteModels,
    ).toBeUndefined()
  })

  it('设置变化后旧列表失效：状态回到 idle，重新刷新按新上下文写入', async () => {
    let region = 'cn'
    const { host } = await booted(async () => [{ id: `m-${region}` }])
    await host.refreshRemoteModels('acme/remote', 'local')
    expect(host.remoteModelsStatus('acme/remote')?.status).toBe('fresh')
    host.configs.update('acme/remote', { settings: { region: 'global' } })
    region = 'global'
    expect(host.remoteModelsStatus('acme/remote')).toEqual({ fetchedAt: null, status: 'idle' })
    expect(host.compareModels('acme/remote', builtin).unmatched).toEqual([])
    await host.refreshRemoteModels('acme/remote', 'local')
    expect(host.remoteModelsStatus('acme/remote')?.status).toBe('fresh')
    expect(host.compareModels('acme/remote', builtin).unmatched.includes('m-global')).toBe(true)
    expect(host.compareModels('acme/remote', builtin).unmatched.includes('m-cn')).toBe(false)
  })

  it('并发刷新按代次保护：慢的旧响应不覆盖新结果', async () => {
    let release!: () => void
    const gate = new Promise<void>((ok) => (release = ok))
    let calls = 0
    const { host } = await booted(async () => {
      calls += 1
      if (calls === 1) await gate
      return [{ id: `m-${calls}` }]
    })
    const first = host.refreshRemoteModels('acme/remote', 'local')
    await until(() => calls === 1)
    const second = host.refreshRemoteModels('acme/remote', 'local')
    await second
    release()
    await first
    // 先发出、后完成的旧请求（m-1）不能覆盖新请求（m-2）的结果
    expect(host.compareModels('acme/remote', builtin).unmatched.includes('m-2')).toBe(true)
    expect(host.compareModels('acme/remote', builtin).unmatched.includes('m-1')).toBe(false)
  })

  it('列表覆盖范围为空时也能查看差异，不把未返回的模型标为缺失', async () => {
    let list: RemoteModel[] = [{ id: 'gpt-x', name: 'GPT X' }]
    const { server, host, catalog } = await booted(async () => list, { scope: [] })
    expect(host.remoteModelsStatus('acme/remote')).toEqual({ fetchedAt: null, status: 'idle' })
    const res = await request(server, '/api/providers/acme/remote/remote-models/refresh', {
      method: 'POST',
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { status: string }).status).toBe('fresh')
    const info = (await catalog()).providers.find((p) => p.id === 'acme/remote')
    expect(info?.remoteModels?.status).toBe('fresh')
    expect(info?.models.every((m) => m.remote === undefined)).toBe(true)
    expect(host.compareModels('acme/remote', builtin).unmatched).toEqual(['gpt-x'])
    list = [{ id: 'gpt-y' }]
    await host.refreshRemoteModels('acme/remote', 'local')
    expect(host.compareModels('acme/remote', builtin).unmatched).toEqual(['gpt-y'])
  })

  it('列表覆盖范围为空时刷新失败也返回 200 并带原因，不当成不支持', async () => {
    const { server } = await booted(
      async () => {
        throw new Error('渠道 502')
      },
      { scope: [] },
    )
    const res = await request(server, '/api/providers/acme/remote/remote-models/refresh', {
      method: 'POST',
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { error?: string }).error).toContain('渠道 502')
  })

  it('后台拉取期间 config 视图带 pending，完成后消失并可在前端读到未接入的 ID', async () => {
    let release!: () => void
    const gate = new Promise<void>((ok) => (release = ok))
    const { server, host } = await booted(
      async () => {
        await gate
        return [{ id: 'gpt-x', name: 'GPT X' }]
      },
      { scope: [] },
    )
    server.plugins.configs.update('acme/remote', { settings: { region: 'global' } })
    // 保存接口触发的后台拉取：返回时仍在进行
    const pulling = host.refreshRemoteModels('acme/remote', 'local')
    const configView = async () =>
      (await (await request(server, '/api/providers/acme/remote/config')).json()) as {
        remoteModelsPending?: boolean
        unmatchedModels?: string[]
      }
    for (let i = 0; i < 50; i++) {
      if ((await configView()).remoteModelsPending === true) break
      await new Promise((ok) => setTimeout(ok, 20))
    }
    expect((await configView()).remoteModelsPending).toBe(true)
    release()
    await pulling
    const settled = await configView()
    // 字段缺省即表示拉取已结束（成功或失败都不再 pending）
    expect(settled.remoteModelsPending).not.toBe(true)
    expect(settled.unmatchedModels).toEqual(['gpt-x'])
    // 宿主侧查询与视图一致
    expect(host.remoteModelsPending('acme/remote')).toBe(false)
  })

  it('pending 按代次管理：旧请求结束不清除仍在进行的新请求', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((ok) => (releaseFirst = ok))
    let releaseSecond!: () => void
    const secondGate = new Promise<void>((ok) => (releaseSecond = ok))
    let calls = 0
    const { host } = await booted(async () => {
      calls += 1
      await (calls === 1 ? firstGate : secondGate)
      return [{ id: `m-${calls}` }]
    })
    const first = host.refreshRemoteModels('acme/remote', 'local')
    await until(() => host.remoteModelsPending('acme/remote'))
    const second = host.refreshRemoteModels('acme/remote', 'local')
    await until(() => calls === 2)
    // 新请求仍在进行：旧请求未结束，pending 不能被任何一方提前清掉
    expect(host.remoteModelsPending('acme/remote')).toBe(true)
    releaseSecond()
    await second
    // 新请求已结束，但旧请求还在：pending 保持到真正的最后一个结束
    expect(host.remoteModelsPending('acme/remote')).toBe(true)
    releaseFirst()
    await first
    expect(host.remoteModelsPending('acme/remote')).toBe(false)
    // 缓存里是新请求的结果
    expect(host.compareModels('acme/remote', builtin).unmatched.includes('m-2')).toBe(true)
    expect(host.compareModels('acme/remote', builtin).unmatched.includes('m-1')).toBe(false)
  })

  it('平台返回的未知模型不能用于对话或图片生成，已声明的模型仍可用', async () => {
    const { host } = await booted(async () => [
      { id: 'brand-new', kind: 'llm' },
      { id: 'new-image', kind: 'image' },
    ])
    await host.refreshRemoteModels('acme/remote', 'local')
    const owner = { ownerId: 'local' }
    await expect(
      host.call('text.chat', 'acme/remote:brand-new', { messages: [] }, owner),
    ).rejects.toThrow(/没有模型/)
    await expect(
      host.call('image.generate', 'acme/remote:new-image', { prompt: 'x' }, owner),
    ).rejects.toThrow(/没有模型/)
    const result = await host.call(
      'text.chat',
      'acme/remote:known',
      { messages: [{ role: 'user', content: '嗨' }] },
      owner,
    )
    expect(result.outputs[0]).toEqual({ type: 'text', text: 'known' })
  })

  it('方舟按量刷新只比对渠道，保留默认值并在请求前拒绝未声明 ID', async () => {
    const { server } = await bootServer()
    const host = server.plugins
    host.configs.update('plein/mock', { enabled: false })
    host.configs.update('volc/ark', { enabled: true, secrets: { ARK_API_KEY: 'fake' } })
    const def = host.registry.providers.get('volc/ark')!.def
    const unknown = 'doubao-seedance-not-declared'
    const supported = 'doubao-seedance-2-6-261215'
    const compare = vi
      .spyOn(def, 'listRemoteModels')
      .mockResolvedValue([
        { id: unknown, kind: 'video' },
        { id: supported },
        { id: 'embedding-unlisted', features: ['structured'] },
      ])
    const submit = vi.spyOn(def, 'submit').mockRejectedValue(new Error('unexpected submission'))
    try {
      expect(host.defaultModel('text.chat')).toBe('volc/ark:doubao-seed-2-1-pro-260915')
      host.configs.setDefaultModel('video.generate', 'volc/ark:' + supported)
      await host.refreshRemoteModels('volc/ark', 'local')
      const api = (await (await request(server, '/api/catalog')).json()) as Catalog
      const ark = api.providers.find((p) => p.id === 'volc/ark')!
      expect(ark.models.find((m) => m.id === supported)).toMatchObject({
        remote: 'available',
        capabilities: ['video.generate'],
      })
      expect(ark.models.some((m) => m.id === unknown)).toBe(false)
      expect(ark.models.some((m) => m.id.startsWith('custom-'))).toBe(false)
      expect(api.defaultModels['video.generate']).toBe('volc/ark:' + supported)
      const cfg = await (await request(server, '/api/providers/volc/ark/config')).json()
      expect(cfg).toMatchObject({ unmatchedModels: [unknown, 'embedding-unlisted'] })
      for (const cap of ['text.chat', 'video.generate'] as const)
        expect(
          host
            .models(cap, { agent: true })
            .some((m) => m.id === unknown || m.id === 'embedding-unlisted'),
        ).toBe(false)
      expect(
        (
          await request(server, '/api/model-defaults', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ capability: 'video.generate', model: 'volc/ark:' + unknown }),
          })
        ).status,
      ).toBe(400)
      await expect(
        host.call('video.generate', 'volc/ark:' + unknown, { prompt: 'x' }, { ownerId: 'local' }),
      ).rejects.toThrow('没有模型')
      expect(submit).not.toHaveBeenCalled()
    } finally {
      compare.mockRestore()
      submit.mockRestore()
    }
  })
})
