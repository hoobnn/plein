import { Readable } from 'node:stream'
import { ProviderError } from '@plein/plugin-sdk'
import type { Voice } from '@plein/protocol'
import { mockProvider } from '@plein/providers'
import { describe, expect, it, vi } from 'vite-plus/test'
import { bootServer, request } from '../testing'
import { credentialFingerprint } from '../plugins/config-store'
import { VoiceStore } from './store'

/** 一秒静音的 16 位单声道 WAV */
function wav() {
  const rate = 8000
  const data = Buffer.alloc(rate * 2)
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

async function setup() {
  const { server } = await bootServer()
  const sample = await server.assets.ingest('local', Readable.from([wav()]), {
    mime: 'audio/wav',
    name: 'sample.wav',
  })
  const post = (body: unknown) =>
    request(server, '/api/voices', { method: 'POST', body: JSON.stringify(body) })
  const list = async () => (await (await request(server, '/api/voices')).json()) as Voice[]
  return { server, sample, post, list }
}

describe('我的音色', () => {
  it('同一槽位与样本再次训练后，其他存储实例的过期状态和试听写回也要被忽略', async () => {
    const { server, sample, post } = await setup()
    vi.spyOn(server.plugins, 'cloneVoice').mockResolvedValue({ status: 'training' })
    const body = {
      provider: 'plein/mock',
      voiceId: 'test-slot',
      name: '旁白',
      sampleAssetId: sample.id,
    }
    const first = (await (await post(body)).json()) as Voice
    const staleStore = new VoiceStore(server.db)
    const stale = staleStore.get('local', first.id)!
    expect((await post(body)).status).toBe(201)
    const fresh = new VoiceStore(server.db).get('local', first.id)!
    expect(fresh.trainingId).not.toEqual(stale.trainingId)
    expect(staleStore.setStatus('local', stale, 'ready', null)).toEqual(fresh)
    expect(staleStore.setPreview('local', stale, sample.id)).toEqual(fresh)
    expect(staleStore.get('local', first.id)).toEqual(fresh)
  })

  it.each(['ready', 'failed', 'preview'] as const)(
    '旧训练的 %s 回包不能写到重新训练的槽位',
    async (mode) => {
      const { server, sample, post, list } = await setup()
      const input = { provider: 'plein/mock', voiceId: 'test-slot', sampleAssetId: sample.id }
      const next = wav()
      next[next.length - 1] = 1
      const second = await server.assets.ingest('local', Readable.from([next]), {
        mime: 'audio/wav',
        name: 'second.wav',
      })
      vi.spyOn(server.plugins, 'cloneVoice').mockResolvedValue({ status: 'training' })
      const first = (await (await post({ ...input, name: '旧训练' })).json()) as Voice
      expect(first).not.toHaveProperty('trainingId')
      let resume!: () => void
      const hold = new Promise<void>((resolve) => {
        resume = resolve
      })
      const status = vi.spyOn(server.plugins, 'voiceStatus').mockImplementationOnce(async () => {
        if (mode !== 'preview') await hold
        if (mode === 'failed') throw new Error('旧查询失败')
        return { status: 'ready', preview: { data: wav(), mime: 'audio/wav' } }
      })
      const ingest = vi.spyOn(server.assets, 'ingest').mockImplementationOnce(async () => {
        await hold
        return sample
      })
      const pending = request(server, '/api/voices/' + first.id + '/refresh', { method: 'POST' })
      await vi.waitFor(() => expect(mode === 'preview' ? ingest : status).toHaveBeenCalledTimes(1))
      const retrained = await post({ ...input, name: '新训练', sampleAssetId: second.id })
      resume()
      expect(retrained.status).toBe(201)
      const expected = {
        id: first.id,
        name: '新训练',
        sampleAssetId: second.id,
        status: 'training',
        message: null,
        previewAssetId: null,
      }
      expect(await (await pending).json()).toMatchObject(expected)
      expect(await list()).toMatchObject([expected])
      expect(ingest).toHaveBeenCalledTimes(mode === 'preview' ? 1 : 0)
    },
  )

  it('同一训练的手动刷新先成功，后到的旧失败不能回滚状态', async () => {
    const { server, sample, post } = await setup()
    const first = (await (
      await post({ provider: 'plein/mock', name: '旁白', sampleAssetId: sample.id })
    ).json()) as Voice
    let resume!: () => void
    const hold = new Promise<void>((resolve) => {
      resume = resolve
    })
    const status = vi
      .spyOn(server.plugins, 'voiceStatus')
      .mockImplementationOnce(async () => {
        await hold
        throw new Error('旧请求失败')
      })
      .mockResolvedValueOnce({ status: 'ready' })
    const refresh = () =>
      request(server, '/api/voices/' + first.id + '/refresh', { method: 'POST' })
    const previous = refresh()
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1))
    expect(await (await refresh()).json()).toMatchObject({ status: 'ready' })
    resume()
    expect(await (await previous).json()).toMatchObject({ status: 'ready', message: null })
    expect(new VoiceStore(server.db).get('local', first.id)).toMatchObject({
      status: 'ready',
      message: null,
    })
  })

  it('上传样本复刻：先记训练中，拉列表时向平台查到可用', async () => {
    const { sample, post, list } = await setup()
    const res = await post({
      provider: 'plein/mock',
      name: '林夏',
      sampleAssetId: sample.id,
      gender: 'female',
    })
    expect(res.status).toBe(201)
    const voice = (await res.json()) as Voice
    expect(voice).toMatchObject({
      provider: 'plein/mock',
      name: '林夏',
      status: 'training',
      sampleAssetId: sample.id,
      gender: 'female',
    })
    // 宿主生成的 ID 满足各家自定义音色 ID 的限制
    expect(voice.voiceId).toMatch(/^[a-z][a-z0-9]{7,}$/)
    // 刚提交过，短时间内不重复查
    expect((await list())[0]!.status).toBe('training')
  })

  it('立即刷新拿到平台状态；登记已有音色不调用平台', async () => {
    const { server, sample, post, list } = await setup()
    const voice = (await (
      await post({ provider: 'plein/mock', name: '旁白', sampleAssetId: sample.id })
    ).json()) as Voice
    const refreshed = await request(server, `/api/voices/${voice.id}/refresh`, { method: 'POST' })
    expect(await refreshed.json()).toMatchObject({ status: 'ready', message: null })
    const existing = await post({ provider: 'doubao/speech', name: '控制台音色', voiceId: 'S_abc' })
    expect(await existing.json()).toMatchObject({
      status: 'ready',
      voiceId: 'S_abc',
      credentialState: null,
    })
    expect((await list()).map((v) => v.name).sort()).toEqual(['控制台音色', '旁白'])
  })

  it('复刻记录创建时的密钥组，切换当前组后仍用原组查训练状态', async () => {
    const { server, sample, post } = await setup()
    const configs = server.plugins.configs
    configs.update('plein/mock', { secrets: { MOCK_API_KEY: 'one' } })
    const credentialId = configs.get('plein/mock').activeCredential!
    const voice = (await (
      await post({ provider: 'plein/mock', name: '旁白', sampleAssetId: sample.id })
    ).json()) as Voice
    expect(voice).toMatchObject({ credentialId, credentialLabel: '默认', credentialState: 'ok' })
    const withTeam = configs.addCredential('plein/mock', '团队', { MOCK_API_KEY: 'two' })
    configs.setActiveCredential('plein/mock', withTeam.credentials[1]!.id)
    const seen: Array<string | undefined> = []
    const status = vi
      .spyOn(mockProvider.voiceClone!, 'status')
      .mockImplementationOnce(async (_voiceId, ctx) => {
        seen.push(ctx.secret('MOCK_API_KEY'))
        return { status: 'ready' }
      })
    try {
      const refreshed = await request(server, `/api/voices/${voice.id}/refresh`, {
        method: 'POST',
      })
      expect(await refreshed.json()).toMatchObject({ status: 'ready', credentialId })
      expect(seen).toEqual(['one'])
    } finally {
      status.mockRestore()
    }
  })

  it.each(['deleted', 'replaced'] as const)('原 Key %s 后不查询音色训练状态', async (mode) => {
    const { server, sample, post, list } = await setup()
    const configs = server.plugins.configs
    configs.update('plein/mock', { secrets: { MOCK_API_KEY: 'one' } })
    const credentialId = configs.get('plein/mock').activeCredential!
    const voice = (await (
      await post({ provider: 'plein/mock', name: '旁白', sampleAssetId: sample.id })
    ).json()) as Voice
    const fingerprint = credentialFingerprint({ MOCK_API_KEY: 'one' })
    expect(voice).toMatchObject({ credentialId, credentialFingerprint: fingerprint })
    const status = vi.spyOn(mockProvider.voiceClone!, 'status')
    try {
      if (mode === 'deleted') {
        const withTeam = configs.addCredential('plein/mock', '团队', { MOCK_API_KEY: 'two' })
        configs.setActiveCredential('plein/mock', withTeam.credentials[1]!.id)
        configs.removeCredential('plein/mock', credentialId)
      } else {
        configs.patchCredential('plein/mock', credentialId, { secrets: { MOCK_API_KEY: 'two' } })
      }
      const refreshed = await request(server, `/api/voices/${voice.id}/refresh`, {
        method: 'POST',
      })
      expect(await refreshed.json()).toMatchObject({
        status: 'training',
        credentialId,
        credentialFingerprint: fingerprint,
        credentialState: mode === 'deleted' ? 'missing' : 'replaced',
        message: expect.stringContaining(
          `音色「旁白」所属的 Key「默认」${mode === 'deleted' ? '已删除' : '已被替换'}，无法查询训练状态。请恢复原 Key，或重新复刻`,
        ),
      })
      expect((await list())[0]).toMatchObject({
        credentialState: mode === 'deleted' ? 'missing' : 'replaced',
      })
      expect(status).not.toHaveBeenCalled()
    } finally {
      status.mockRestore()
    }
  })

  it('同一音色再登记覆盖原记录；改名、删除', async () => {
    const { server, post, list } = await setup()
    const first = (await (
      await post({ provider: 'doubao/speech', name: '甲', voiceId: 'S_abc' })
    ).json()) as Voice
    const again = (await (
      await post({ provider: 'doubao/speech', name: '乙', voiceId: 'S_abc' })
    ).json()) as Voice
    expect(again.id).toBe(first.id)
    const renamed = await request(server, `/api/voices/${first.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: '丙', age: 'mature' }),
    })
    expect(await renamed.json()).toMatchObject({
      name: '丙',
      age: 'mature',
      credentialState: null,
    })
    expect((await request(server, `/api/voices/${first.id}`, { method: 'DELETE' })).status).toBe(
      204,
    )
    expect(await list()).toEqual([])
  })

  it('不支持复刻的平台、非音频样本、缺音色 ID 都直接拒绝', async () => {
    const { server, sample, post } = await setup()
    expect(
      (await post({ provider: 'plein/nope', name: 'x', sampleAssetId: sample.id })).status,
    ).toBe(400)
    expect(
      (await post({ provider: 'plein/mock', name: 'x', sampleAssetId: 'f'.repeat(64) })).status,
    ).toBe(400)
    expect((await post({ provider: 'plein/mock', name: 'x' })).status).toBe(400)
    server.plugins.configs.update('plein/mock', { enabled: false })
    const disabled = await post({ provider: 'plein/mock', name: 'x', sampleAssetId: sample.id })
    expect(disabled.status).toBe(422)
    expect(await disabled.json()).toMatchObject({ message: expect.stringContaining('未启用') })
  })
})

it('音色设计走独立能力并持久保存试听资产；模式不混用', async () => {
  const { server, post, sample, list } = await setup()
  server.plugins.configs.update('plein/mock', { secrets: { MOCK_API_KEY: 'design' } })
  const credentialId = server.plugins.configs.get('plein/mock').activeCredential
  const response = await post({
    mode: 'design',
    provider: 'plein/mock',
    name: '设计女声',
    prompt: '清澈女声',
    previewText: '这是一段试听。',
  })
  expect(response.status).toBe(201)
  const voice = (await response.json()) as Voice
  expect(voice).toMatchObject({
    source: 'design',
    status: 'ready',
    sampleAssetId: null,
    previewAssetId: expect.any(String),
    credentialId,
  })
  expect(server.assets.get('local', voice.previewAssetId!)).toMatchObject({
    kind: 'audio',
    mime: 'audio/wav',
  })
  expect((await list())[0]).toMatchObject({
    previewAssetId: voice.previewAssetId,
    source: 'design',
    credentialId,
  })
  expect(
    (
      await post({
        mode: 'design',
        provider: 'plein/mock',
        name: '错误',
        sampleAssetId: sample.id,
        prompt: '男声',
        previewText: '试听',
      })
    ).status,
  ).toBe(400)
  expect((await post({ mode: 'clone', provider: 'plein/mock', name: '错误' })).status).toBe(400)
  expect(
    (await post({ mode: 'design', provider: 'plein/mock', name: '错误', prompt: '男声' })).status,
  ).toBe(400)
  server.plugins.configs.update('plein/mock', { enabled: false })
  expect(
    (
      await post({
        mode: 'design',
        provider: 'plein/mock',
        name: '错误',
        prompt: '男声',
        previewText: '试听',
      })
    ).status,
  ).toBe(422)
})

it.each(['submitted', 'unknown'] as const)(
  '音色本地落库失败时返回平台执行情况 %s 和核查用的音色 ID',
  async (outcome) => {
    const { server, post } = await setup()
    const design = vi.spyOn(server.plugins, 'designVoice')
    const write = vi.spyOn(VoiceStore.prototype, 'save').mockImplementationOnce(() => {
      throw new Error('磁盘错误')
    })
    try {
      if (outcome === 'submitted')
        design.mockResolvedValueOnce({ status: 'ready', voiceId: 'remote-voice' })
      else
        design.mockRejectedValueOnce(
          new ProviderError('unknown', '等待回执中断', { outcome: 'unknown' }),
        )
      const response = await post({
        mode: 'design',
        provider: 'plein/mock',
        voiceId: 'requested-voice',
        name: '声音',
        prompt: '自然',
        previewText: '你好',
      })
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({
        execution_outcome: outcome,
        provider: 'plein/mock',
        voice_id: outcome === 'submitted' ? 'remote-voice' : 'requested-voice',
      })
      expect(design).toHaveBeenCalledTimes(1)
    } finally {
      design.mockRestore()
      write.mockRestore()
    }
  },
)

it('远端提交结果未知保留音色 ID，不自动重试；试听落库失败不丢失成功音色', async () => {
  const { server, post, list } = await setup()
  const call = vi
    .spyOn(server.plugins, 'designVoice')
    .mockRejectedValueOnce(new ProviderError('unavailable', '网络断开', { outcome: 'unknown' }))
  const response = await post({
    mode: 'design',
    provider: 'plein/mock',
    name: '待核查',
    prompt: '男声',
    previewText: '试听',
  })
  const pending = (await response.json()) as Voice
  expect(response.status).toBe(201)
  expect(pending).toMatchObject({
    status: 'training',
    voiceId: expect.stringMatching(/^plein/),
    message: expect.stringContaining('平台暂时没回结果'),
  })
  expect(pending.message).toContain(pending.voiceId)
  expect(call).toHaveBeenCalledTimes(1)
  call.mockRestore()
  vi.spyOn(server.assets, 'ingest').mockRejectedValueOnce(new Error('disk full'))
  const ready = await post({
    mode: 'design',
    provider: 'plein/mock',
    name: '成功设计',
    prompt: '女声',
    previewText: '试听',
  })
  expect(ready.status).toBe(201)
  expect(await ready.json()).toMatchObject({
    status: 'ready',
    voiceId: expect.stringMatching(/^plein/),
    previewAssetId: null,
  })
  expect(await list()).toHaveLength(2)
})
