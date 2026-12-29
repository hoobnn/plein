import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { connect, createElement, type PleinDoc } from '@plein/doc'
import { stableStringify } from '@plein/canonical'
import { parseModelRef, ProviderError, type PortValue } from '@plein/plugin-sdk'
import { API, type SubtitleRecognitionInfo } from '@plein/protocol'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AuthEnv } from '../auth'
import { addNode, bootServer, createCanvas, mockModel, mockSettings } from '../testing'
import { subtitleRoutes } from './routes'
import * as journal from './journal'
import { cacheParams } from '../runs/cache-key'
import { sequenceNode } from '@plein/nodes'
import { assets, user } from '../storage/schema'

afterEach(() => vi.restoreAllMocks())

/** 序列锚定前冻结的实际输入：只剩送入模型的内容，不含来源/输出口/候选等溯源字段 */
function legacyContentInputs(inputs: Record<string, PortValue[]>): Record<string, PortValue[]> {
  return Object.fromEntries(
    Object.entries(inputs).map(([port, values]) => [
      port,
      values.map(
        ({
          source: _source,
          sourcePort: _sourcePort,
          edgeId: _edgeId,
          resultId: _resultId,
          runId: _runId,
          originCanvasId: _originCanvasId,
          originNodeId: _originNodeId,
          sourceCanvasId: _sourceCanvasId,
          generationOrigin: _generationOrigin,
          ...value
        }: PortValue & { originCanvasId?: string; originNodeId?: string }) => value,
      ),
    ]),
  )
}

async function setup() {
  const { server, dataDir } = await bootServer()
  mockSettings(server, {})
  const result = await server.plugins.call(
    'audio.speech',
    mockModel('audio.speech'),
    { text: '一。二。' },
    { ownerId: 'local' },
  )
  const assetId = result.assets[0]!.assetId
  const deps = { db: server.db, host: server.plugins, assets: server.assets, dataDir }
  const app = (owner = 'local', role: 'owner' | 'viewer' = 'owner') =>
    new Hono<AuthEnv>()
      .use('*', (c, next) => {
        c.set('principal', { id: owner, role })
        return next()
      })
      .route('/', subtitleRoutes(deps))
  const call = (a = app()) =>
    a.request(API.subtitleRecognize, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: mockModel('audio.transcribe'), assetIds: [assetId] }),
    })
  const entry = server.plugins.registry.providers.get('plein/mock')!
  entry.def = { ...entry.def }
  return { server, dataDir, assetId, app, call, entry }
}

describe('字幕显式识别与持久恢复', () => {
  it('首所有者继承已落盘的字幕附件和识别结果，取回时不再提交', async () => {
    const s = await setup()
    const bytes = new Uint8Array([4, 3, 2, 1])
    const submit = vi.spyOn(s.entry.def, 'submit').mockResolvedValueOnce({
      state: 'succeeded',
      outputs: [
        { type: 'json', value: { segments: [{ start: 0, end: 1, text: '原结果' }] } },
        { type: 'file', kind: 'audio', mime: 'application/octet-stream', data: bytes },
      ],
    })
    vi.spyOn(s.server.assets, 'ingest').mockRejectedValueOnce(new Error('disk offline'))
    const failed = await s.call()
    expect(await failed.json()).toMatchObject({ recovery: { recovery: { state: 'fetch_failed' } } })
    const input = s.server.db
      .select()
      .from(assets)
      .all()
      .find((row) => row.id === s.assetId)!
    s.server.db
      .insert(assets)
      .values({ ...input, owner_id: 'first' })
      .run()
    s.server.db
      .insert(user)
      .values({
        id: 'first',
        name: '所有者',
        email: 'first@example.invalid',
        emailVerified: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      })
      .run()
    const recovered = await s.call(s.app('first'))
    expect(await recovered.json()).toMatchObject({
      transcripts: { [s.assetId]: [{ start: 0, end: 1, text: '原结果' }] },
    })
    const id = createHash('sha256').update(bytes).digest('hex')
    expect(new Uint8Array(await s.server.assets.readOriginal('first', id))).toEqual(bytes)
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('首个账号沿用已受理的 local 记录，新旧 journal 并存也不会重新提交；其他音频所有者保持独立', async () => {
    const s = await setup()
    const asset = s.server.db
      .select()
      .from(assets)
      .all()
      .find((row) => row.id === s.assetId)!
    for (const owner of ['first', 'other'])
      s.server.db
        .insert(assets)
        .values({ ...asset, owner_id: owner })
        .run()
    s.entry.def.lookup = undefined
    s.entry.def.idempotent = false
    const submit = vi
      .spyOn(s.entry.def, 'submit')
      .mockRejectedValue(new ProviderError('unknown', '等待平台核查', { outcome: 'unknown' }))
    const { recovery: legacy } = (await (await s.call()).json()) as {
      recovery: SubtitleRecognitionInfo
    }
    const { assetId, model } = legacy
    const root = join(s.dataDir, 'subtitle-recognition')
    const files = () => readdirSync(root).filter((f) => f.endsWith('.json'))
    const [legacyFile] = files()
    expect(
      (
        await s.app().request(API.subtitleRecover, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            assetId,
            model,
            expected: legacy.expected,
            operation: { action: 'attach', remoteId: 'previous-remote' },
          }),
        })
      ).status,
    ).toBe(200)
    // An earlier version can also have left a journal under the future account ID.
    const { recovery: accountRecord } = (await (await s.call(s.app('first'))).json()) as {
      recovery: SubtitleRecognitionInfo
    }
    const accountFile = files().find((f) => f !== legacyFile)!
    s.server.db
      .insert(user)
      .values({
        id: 'first',
        name: '所有者',
        email: 'owner@example.invalid',
        emailVerified: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      })
      .run()
    const lookup = async (owner: string) =>
      (
        await s
          .app(owner)
          .request(API.subtitleRecognition + '?' + new URLSearchParams({ assetId, model }))
      ).json()
    expect(await lookup('first')).toMatchObject({ expected: accountRecord.expected })
    expect(await lookup('other')).toBeNull()
    journal.writeRecord(join(root, accountFile), {
      assetId,
      model,
      record: null,
      confirmedReset: true,
    })
    expect(await lookup('first')).toMatchObject({
      recovery: { state: 'remote_pending', remoteId: 'previous-remote' },
    })
    const poll = vi.fn().mockResolvedValue({
      state: 'succeeded',
      outputs: [{ type: 'json', value: { segments: [{ start: 0, end: 1, text: '原任务' }] } }],
    })
    s.entry.def.poll = poll
    expect((await s.call(s.app('first'))).status).toBe(200)
    expect(poll.mock.calls[0]?.[0]).toBe('previous-remote')
    expect(submit).toHaveBeenCalledTimes(2)
  })

  it('同平台有异步视频接口时，同步识别仍不接受平台任务 ID', async () => {
    const s = await setup()
    s.entry.def.lookup = undefined
    s.entry.def.idempotent = false
    s.entry.def.pollable = (_, capability) => capability === 'video.generate'
    vi.spyOn(s.entry.def, 'submit').mockRejectedValueOnce(
      new ProviderError('unknown', '连接中断', { outcome: 'unknown' }),
    )
    const poll = vi.spyOn(s.entry.def, 'poll')
    const first = await s.call()
    const { recovery } = (await first.json()) as { recovery: SubtitleRecognitionInfo }
    expect(recovery.recovery).toMatchObject({ state: 'submit_unknown', attachable: false })
    expect(recovery.recovery.note).not.toContain('填平台任务 ID')
    const response = await s.app().request(API.subtitleRecover, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assetId: s.assetId,
        model: recovery.model,
        expected: recovery.expected,
        operation: { action: 'attach', remoteId: 'manual-asr' },
      }),
    })
    expect(response.status).toBe(400)
    expect(poll).not.toHaveBeenCalled()
  })

  it('未知识别可人工关联平台任务，状态重载后仍可见，关联只续查不提交', async () => {
    const s = await setup()
    s.entry.def.lookup = undefined
    s.entry.def.idempotent = false
    const submit = vi
      .spyOn(s.entry.def, 'submit')
      .mockRejectedValueOnce(new ProviderError('unknown', '连接中断', { outcome: 'unknown' }))
    const first = await s.call()
    const { recovery } = (await first.json()) as { recovery: SubtitleRecognitionInfo }
    expect(recovery.recovery.state).toBe('submit_unknown')
    const lookup = await s
      .app()
      .request(
        `${API.subtitleRecognition}?${new URLSearchParams({ model: mockModel('audio.transcribe'), assetId: s.assetId })}`,
      )
    expect(await lookup.json()).toMatchObject({
      expected: recovery.expected,
      recovery: { state: 'submit_unknown' },
    })
    const body = {
      assetId: s.assetId,
      model: mockModel('audio.transcribe'),
      expected: recovery.expected,
      operation: { action: 'attach', remoteId: 'manual-asr' },
    }
    const recover = () =>
      s.app().request(API.subtitleRecover, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await recover()).status).toBe(200)
    expect((await recover()).status).toBe(409)
    const poll = vi.fn().mockResolvedValue({
      state: 'succeeded',
      outputs: [
        { type: 'json', value: { segments: [{ start: 0.1, end: 0.8, text: '关联取回' }] } },
      ],
    })
    s.entry.def.poll = poll
    expect((await s.call()).status).toBe(200)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(poll.mock.calls[0]![0]).toBe('manual-asr')
  })

  it('未知识别只有明确确认未受理才能重提，保留原 journal 审计记录', async () => {
    const s = await setup()
    s.entry.def.lookup = undefined
    s.entry.def.idempotent = false
    const submit = vi
      .spyOn(s.entry.def, 'submit')
      .mockRejectedValueOnce(new ProviderError('unknown', '连接中断', { outcome: 'unknown' }))
    const { recovery } = (await (await s.call()).json()) as { recovery: SubtitleRecognitionInfo }
    const body = {
      assetId: s.assetId,
      model: mockModel('audio.transcribe'),
      expected: recovery.expected,
      operation: { action: 'resubmit' },
    }
    const recover = (confirmedNotAccepted: boolean) =>
      s.app().request(API.subtitleRecover, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, confirmedNotAccepted }),
      })
    expect((await recover(false)).status).toBe(400)
    expect((await recover(true)).status).toBe(200)
    expect(submit).toHaveBeenCalledTimes(1)
    expect((await s.call()).status).toBe(200)
    expect(submit).toHaveBeenCalledTimes(2)
    const file = readdirSync(join(s.dataDir, 'subtitle-recognition')).find((f) =>
      f.endsWith('.json'),
    )!
    const stored = JSON.parse(readFileSync(join(s.dataDir, 'subtitle-recognition', file), 'utf8'))
    expect(stored.history[0]).toMatchObject({
      action: 'confirmed_not_accepted',
      record: { state: 'unknown' },
    })
    expect(stored.record.state).toBe('done')
    const starts = stored.audit.filter((e: { kind: string }) => e.kind === 'submit_started')
    expect(starts).toHaveLength(2)
    expect(starts[0].requestId).not.toBe(starts[1].requestId)
    expect(stored.history[0].record.trace.requestId).toBe(starts[0].requestId)
    expect(stored.record.trace.requestId).toBe(starts[1].requestId)
    expect(stored.audit).toContainEqual(
      expect.objectContaining({
        kind: 'manual_resubmit',
        previousState: 'unknown',
        requestId: starts[0].requestId,
      }),
    )
  })

  it('配音来源即使提交未知也拒绝换组重提识别', async () => {
    const s = await setup()
    const config = s.server.plugins.configs.update('plein/mock', {
      secrets: { MOCK_API_KEY: 'one' },
    })
    const originalId = config.activeCredential!
    s.entry.def.lookup = undefined
    s.entry.def.idempotent = false
    vi.spyOn(s.entry.def, 'submit').mockRejectedValueOnce(
      new ProviderError('unknown', '连接中断', { outcome: 'unknown' }),
    )
    expect((await s.call()).status).toBe(422)
    const file = readdirSync(join(s.dataDir, 'subtitle-recognition')).find((f) =>
      f.endsWith('.json'),
    )!
    const path = join(s.dataDir, 'subtitle-recognition', file)
    const stored = journal.readRecord(path)!
    journal.writeRecord(path, {
      ...stored,
      record: { ...stored.record!, credentialSource: 'voice', credentialVoice: '旁白' },
    })
    const withTeam = s.server.plugins.configs.addCredential('plein/mock', '团队', {
      MOCK_API_KEY: 'two',
    })
    s.server.plugins.configs.setActiveCredential('plein/mock', withTeam.credentials[1]!.id)
    s.server.plugins.configs.removeCredential('plein/mock', originalId)
    const lookup = await s
      .app()
      .request(
        `${API.subtitleRecognition}?${new URLSearchParams({ model: mockModel('audio.transcribe'), assetId: s.assetId })}`,
      )
    const current = (await lookup.json()) as SubtitleRecognitionInfo
    expect(current.recovery).toMatchObject({
      state: 'submit_unknown',
      attachable: true,
      credentialLost: { reason: 'missing', voice: '旁白' },
    })

    const response = await s.app().request(API.subtitleRecover, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: current.model,
        assetId: current.assetId,
        expected: current.expected,
        operation: { action: 'resubmit', credentialChange: true },
        confirmedNotAccepted: true,
      }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      message: '音色「旁白」所属的 Key 已失效，请改用其他音色或重新复刻后再运行',
    })
  })

  it('原 Key 删除后可确认用当前组重提识别，新记录使用当前组', async () => {
    const s = await setup()
    const config = s.server.plugins.configs.update('plein/mock', {
      secrets: { MOCK_API_KEY: 'one' },
    })
    const originalId = config.activeCredential!
    mockSettings(s.server, { latencyMs: 1 })
    const poll = vi
      .spyOn(s.entry.def, 'poll')
      .mockRejectedValue(new ProviderError('unavailable', '稍后再查', { retryable: true }))
    const first = await s.call()
    expect(first.status).toBe(422)
    poll.mockRestore()
    mockSettings(s.server, { latencyMs: 0 })
    const withTeam = s.server.plugins.configs.addCredential('plein/mock', '团队', {
      MOCK_API_KEY: 'two',
    })
    const teamId = withTeam.credentials[1]!.id
    s.server.plugins.configs.setActiveCredential('plein/mock', teamId)
    s.server.plugins.configs.removeCredential('plein/mock', originalId)

    const lookup = await s
      .app()
      .request(
        `${API.subtitleRecognition}?${new URLSearchParams({ model: mockModel('audio.transcribe'), assetId: s.assetId })}`,
      )
    const current = (await lookup.json()) as SubtitleRecognitionInfo
    expect(current.recovery).toMatchObject({
      state: 'remote_pending',
      refetchable: true,
      credentialLost: { reason: 'missing' },
      credentialLabel: '默认',
      currentCredentialLabel: '团队',
      note: '原来的 Key「默认」已删除，无法取回之前的结果。为避免重复计费没有自动重新提交。',
    })
    const resubmit = (credentialChange?: true) =>
      s.app().request(API.subtitleRecover, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: current.model,
          assetId: current.assetId,
          expected: current.expected,
          operation: { action: 'resubmit', ...(credentialChange ? { credentialChange } : {}) },
          confirmedNotAccepted: true,
        }),
      })
    const unconfirmed = await resubmit()
    expect(unconfirmed.status).toBe(400)
    expect(await unconfirmed.json()).toMatchObject({
      message: '原来的 Key 已不可用，重新提交需要确认改用当前 Key',
    })
    const recovered = await resubmit(true)
    expect(recovered.status).toBe(200)
    const submit = vi.spyOn(s.entry.def, 'submit')
    expect((await s.call()).status).toBe(200)
    expect(submit.mock.calls[0]![1].secret('MOCK_API_KEY')).toBe('two')
    const file = readdirSync(join(s.dataDir, 'subtitle-recognition')).find((f) =>
      f.endsWith('.json'),
    )!
    const stored = journal.readRecord(join(s.dataDir, 'subtitle-recognition', file))!
    expect(stored.record).toMatchObject({
      state: 'done',
      credentialId: teamId,
      credentialLabel: '团队',
    })
  })

  it('标记已处理后再次识别会重开恢复，原 Key 恢复后可续查', async () => {
    const s = await setup()
    const config = s.server.plugins.configs.update('plein/mock', {
      secrets: { MOCK_API_KEY: 'one' },
    })
    const credentialId = config.activeCredential!
    mockSettings(s.server, { latencyMs: 1 })
    const submit = vi.spyOn(s.entry.def, 'submit')
    const poll = vi
      .spyOn(s.entry.def, 'poll')
      .mockRejectedValueOnce(new ProviderError('unavailable', '稍后再查', { retryable: true }))
    expect((await s.call()).status).toBe(422)
    poll.mockRestore()
    mockSettings(s.server, { latencyMs: 0 })
    s.server.plugins.configs.patchCredential('plein/mock', credentialId, {
      secrets: { MOCK_API_KEY: 'two' },
    })
    const lookup = await s
      .app()
      .request(
        `${API.subtitleRecognition}?${new URLSearchParams({ model: mockModel('audio.transcribe'), assetId: s.assetId })}`,
      )
    const current = (await lookup.json()) as SubtitleRecognitionInfo
    const dismissed = await s.app().request(API.subtitleRecover, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: current.model,
        assetId: current.assetId,
        expected: current.expected,
        operation: { action: 'dismiss' },
      }),
    })
    expect(dismissed.status).toBe(200)

    const reopened = await s.call()
    expect(reopened.status).toBe(422)
    expect(await reopened.json()).toMatchObject({
      recovery: {
        recovery: { state: 'remote_pending', credentialLost: { reason: 'replaced' } },
      },
    })
    s.server.plugins.configs.patchCredential('plein/mock', credentialId, {
      secrets: { MOCK_API_KEY: 'one' },
    })
    expect((await s.call()).status).toBe(200)
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it.each(
    (['current-source', 'legacy-no-source', 'legacy-no-metadata'] as const).flatMap((encoding) =>
      (['matching', 'owner', 'asset', 'model', 'adapter', 'unknown', 'checksum'] as const).map(
        (variant) => [encoding, variant] as const,
      ),
    ),
  )('历史 ASR 迁移只复用精确版本和来源：%s / %s', async (encoding, variant) => {
    const s = await setup()
    const { id: canvasId, doc } = await createCanvas(s.server)
    const video = await s.server.plugins.call(
      'video.generate',
      mockModel('video.generate'),
      { prompt: '历史镜头' },
      { ownerId: 'local' },
    )
    const clip = createElement(doc, {
      kind: 'video',
      assetId: video.assets[0]!.assetId,
      x: 0,
      y: 0,
      w: 100,
      h: 100,
    })
    const audio = createElement(doc, {
      kind: 'audio',
      assetId: s.assetId,
      x: 0,
      y: 200,
      w: 100,
      h: 100,
    })
    const seq = addNode(doc, 'plein/sequence', {
      params: { asrTiming: true, model: mockModel('audio.transcribe') },
    })
    connect(doc, [clip, 'video'], [seq, 'clips'])
    connect(doc, [audio, 'audio'], [seq, 'dialogue'])
    const inspection = await s.server.runs.inspect(
      doc,
      doc.get(seq)!,
      'local',
      new AbortController().signal,
    )
    expect(inspection.input.inputHash).toMatch(/^v2:/)
    const input = inspection.inputs.dialogue![0]!
    if (!('assetId' in input)) throw new Error('fixture needs audio')
    const model = mockModel('audio.transcribe')
    const key = `${createHash('sha256')
      .update(
        stableStringify({
          capability: 'audio.transcribe',
          model,
          input: { audio: { assetId: input.assetId, kind: 'audio', mime: input.mime } },
        }),
      )
      .digest('hex')}#0`
    const jobId = 'legacy-confirmed-asr'
    s.server.runs.store.insert({
      id: jobId,
      ownerId: variant === 'owner' ? 'other' : 'local',
      canvasId,
      nodeId: seq,
      nodeType: 'plein/sequence',
    })
    const frozen = {
      params: inspection.params,
      inputs: inspection.inputs,
      inputHash: inspection.input.inputHash,
    }
    if (encoding !== 'current-source') {
      // 真实旧快照不保存新增图层/渲染默认值。
      const {
        overlays: _overlays,
        subtitleRender: _render,
        subtitleAnimation: _animation,
        ...oldParams
      } = frozen.params
      frozen.params = oldParams
      const modelSpec = s.entry.def.models.find((spec) => spec.id === parseModelRef(model)!.model)!
      // 序列锚定前的旧快照不保存溯源字段；只剥 source 的旧迁移读法也要认。
      if (encoding === 'legacy-no-metadata') frozen.inputs = legacyContentInputs(frozen.inputs)
      const oldInputs = Object.fromEntries(
        Object.entries(frozen.inputs).map(([port, values]) => [
          port,
          values.map(({ source: _source, ...value }) => value),
        ]),
      )
      frozen.inputHash = `v2:${createHash('sha256')
        .update(
          stableStringify({
            type: 'plein/sequence',
            // 旧任务按当前节点版本重算，版本变了就不再复用旧结果
            version: sequenceNode.version,
            params: cacheParams(oldParams),
            inputs: oldInputs,
            model: {
              ref: model,
              version: modelSpec.version,
              plugin: s.server.plugins.registry.plugin(s.entry.plugin)!.manifest.version,
            },
          }),
        )
        .digest('hex')}`
    }
    if (variant === 'checksum') frozen.inputHash = `v2:${'f'.repeat(64)}`
    // 负例要改真正写进 DB 的那份冻结输入：旧快照可能已经换成了新对象
    const storedAudio = (frozen.inputs.dialogue ?? []).find(
      (value): value is PortValue & { assetId: string } =>
        value.type === 'audio' && 'assetId' in value && value.assetId === input.assetId,
    )
    if (variant === 'asset') {
      if (!storedAudio) throw new Error('fixture needs audio')
      storedAudio.assetId = 'e'.repeat(64)
    }
    if (variant === 'model') frozen.params.model = 'other/model:asr'
    s.server.runs.store.update(jobId, { status: 'succeeded', frozen: JSON.stringify(frozen) })
    s.server.runs.store.journal(jobId).set(
      key,
      variant === 'unknown'
        ? { state: 'unknown', at: Date.now(), message: '历史提交不明' }
        : {
            state: 'done',
            result: {
              outputs: [
                {
                  type: 'json',
                  value: { segments: [{ start: 0.2, end: 0.8, text: '历史确认结果' }] },
                },
              ],
              assets: [],
            },
          },
    )
    const submit = vi.spyOn(s.entry.def, 'submit')
    const manifest = s.server.plugins.registry.plugin(s.entry.plugin)!.manifest
    const original = manifest.version
    try {
      if (variant === 'adapter') manifest.version = '99.0.0'
      const response = await s.call()
      if (variant === 'unknown') {
        expect(response.status).toBe(422)
        expect(((await response.json()) as { message: string }).message).toContain(jobId)
        expect(submit).not.toHaveBeenCalled()
      } else {
        expect(response.status).toBe(200)
        const body = (await response.json()) as {
          transcripts: Record<string, Array<{ text: string }>>
        }
        expect(submit).toHaveBeenCalledTimes(variant === 'matching' ? 0 : 1)
        if (variant === 'matching')
          expect(body.transcripts[s.assetId]![0]!.text).toBe('历史确认结果')
      }
    } finally {
      manifest.version = original
      ;(doc as PleinDoc).destroy()
    }
  })

  it('远端已受理时保留任务 ID；恢复只续查，并与本地维护互斥', async () => {
    const s = await setup()
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const submit = vi
      .spyOn(s.entry.def, 'submit')
      .mockResolvedValue({ state: 'pending', remoteId: 'asr-remote-1', pollAfterMs: 0 })
    const poll = vi
      .fn()
      .mockImplementationOnce(async () => {
        entered()
        await gate
        throw new Error('查询连接断开')
      })
      .mockResolvedValue({
        state: 'succeeded',
        outputs: [
          { type: 'json', value: { segments: [{ start: 0.1, end: 0.9, text: '已识别' }] } },
        ],
      })
    s.entry.def.poll = poll
    const first = s.call()
    await ready
    expect(s.server.assets.activity.busy).toBe(true)
    await expect(s.server.assets.activity.exclusive(async () => true)).rejects.toThrow(
      '素材正在写入',
    )
    release()
    expect((await first).status).toBe(422)
    expect(s.server.assets.activity.busy).toBe(false)
    expect((await s.call()).status).toBe(200)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(poll.mock.calls.map(([id]) => id)).toEqual(['asr-remote-1', 'asr-remote-1'])
    const file = readdirSync(join(s.dataDir, 'subtitle-recognition')).find((f) =>
      f.endsWith('.json'),
    )!
    const stored = JSON.parse(readFileSync(join(s.dataDir, 'subtitle-recognition', file), 'utf8'))
    expect(stored).toMatchObject({
      assetId: s.assetId,
      record: { state: 'done', remoteId: 'asr-remote-1' },
    })
  })

  it('并发、再次识别以及重新创建路由都复用已识别音频；版本变化才失效', async () => {
    const s = await setup()
    const submit = vi.spyOn(s.entry.def, 'submit')
    const app = s.app()
    const results = await Promise.all([s.call(app), s.call(app)])
    expect(results.map((r) => r.status)).toEqual([200, 200])
    const body = (await results[0]!.json()) as { transcripts: Record<string, unknown[]> }
    expect(body.transcripts[s.assetId]).toHaveLength(2)
    expect((await s.call()).status).toBe(200)
    expect(submit).toHaveBeenCalledTimes(1)
    const version = s.server.plugins.registry.plugin(s.entry.plugin)!.manifest
    const original = version.version
    try {
      version.version = '99.0.0'
      expect((await s.call()).status).toBe(200)
      expect(submit).toHaveBeenCalledTimes(2)
    } finally {
      version.version = original
    }
  })

  it('提交未知保存 journal，重复请求和重建路由都不会重新提交', async () => {
    const s = await setup()
    s.entry.def.lookup = undefined
    s.entry.def.idempotent = false
    const submit = vi
      .spyOn(s.entry.def, 'submit')
      .mockRejectedValue(new ProviderError('unknown', '连接中断', { outcome: 'unknown' }))
    expect((await s.call()).status).toBe(422)
    expect((await s.call()).status).toBe(422)
    expect(submit).toHaveBeenCalledTimes(1)
    const records = readdirSync(join(s.dataDir, 'subtitle-recognition')).filter((f) =>
      f.endsWith('.json'),
    )
    expect(records).toHaveLength(1)
    expect(
      JSON.parse(readFileSync(join(s.dataDir, 'subtitle-recognition', records[0]!), 'utf8')).record
        .state,
    ).toBe('unknown')
  })

  it('只读和其他所有者不能提交识别；未返回时间戳时明确报错且不重提', async () => {
    const s = await setup()
    const submit = vi
      .spyOn(s.entry.def, 'submit')
      .mockResolvedValue({ state: 'succeeded', outputs: [{ type: 'text', text: '没有时间戳' }] })
    expect((await s.call(s.app('local', 'viewer'))).status).toBe(403)
    expect((await s.call(s.app('other'))).status).toBe(404)
    expect(submit).not.toHaveBeenCalled()
    expect((await s.call()).status).toBe(422)
    expect((await s.call()).status).toBe(422)
    expect(submit).toHaveBeenCalledTimes(1)
  })
})

it('字幕审计在submit入口前已持久化，同一次调用的响应关联ID也保存', async () => {
  const s = await setup()
  vi.spyOn(s.entry.def, 'submit').mockImplementationOnce(async (_request, ctx) => {
    const file = readdirSync(join(s.dataDir, 'subtitle-recognition')).find((f) =>
      f.endsWith('.json'),
    )!
    const stored = journal.readRecord(join(s.dataDir, 'subtitle-recognition', file))!
    expect(stored.record?.trace?.requestId).toBe(ctx.submission?.requestId)
    expect(stored.audit).toContainEqual(
      expect.objectContaining({ kind: 'submit_started', requestId: ctx.submission?.requestId }),
    )
    ctx.submission!.response({ logId: 'local-asr-log', httpStatus: 200 })
    return {
      state: 'succeeded',
      outputs: [{ type: 'json', value: { segments: [{ start: 0, end: 1, text: 'local' }] } }],
    }
  })
  expect((await s.call()).status).toBe(200)
  const file = readdirSync(join(s.dataDir, 'subtitle-recognition')).find((f) =>
    f.endsWith('.json'),
  )!
  const stored = journal.readRecord(join(s.dataDir, 'subtitle-recognition', file))!
  expect(stored.audit).toContainEqual(
    expect.objectContaining({ kind: 'response', logId: 'local-asr-log', httpStatus: 200 }),
  )
})

it('字幕提交前写失败不调用submit，人工恢复写失败不丢原未知证据', async () => {
  const s = await setup()
  s.entry.def.lookup = undefined
  s.entry.def.idempotent = false
  const submit = vi
    .spyOn(s.entry.def, 'submit')
    .mockRejectedValueOnce(new ProviderError('unknown', 'local lost', { outcome: 'unknown' }))
  const write = vi.spyOn(journal, 'writeRecord')
  write.mockImplementationOnce(() => {
    throw new Error('disk unavailable')
  })
  expect((await s.call()).status).toBe(422)
  expect(submit).not.toHaveBeenCalled()
  const { recovery } = (await (await s.call()).json()) as { recovery: SubtitleRecognitionInfo }
  expect(submit).toHaveBeenCalledTimes(1)
  expect(recovery.submissionHistory).toContainEqual(
    expect.objectContaining({ kind: 'submit_started' }),
  )
  const file = readdirSync(join(s.dataDir, 'subtitle-recognition')).find((f) =>
    f.endsWith('.json'),
  )!
  const path = join(s.dataDir, 'subtitle-recognition', file)
  const before = readFileSync(path, 'utf8')
  write.mockImplementationOnce(() => {
    throw new Error('disk unavailable')
  })
  const response = await s.app().request(API.subtitleRecover, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      assetId: s.assetId,
      model: mockModel('audio.transcribe'),
      expected: recovery.expected,
      operation: { action: 'resubmit' },
      confirmedNotAccepted: true,
    }),
  })
  expect(response.status).toBe(500)
  expect(readFileSync(path, 'utf8')).toBe(before)
  expect(submit).toHaveBeenCalledTimes(1)
})

it.each(['refetch', 'attach'] as const)(
  '%s 只续查指定任务，合并已完成缓存时不提交未识别的其他音频',
  async (action) => {
    const s = await setup()
    const app = s.app()
    const model = mockModel('audio.transcribe')
    const extra = async (duration: number) =>
      (
        await s.server.plugins.call(
          'audio.sfx',
          mockModel('audio.sfx'),
          { prompt: '测试声', duration },
          { ownerId: 'local' },
        )
      ).assets[0]!.assetId
    const uncached = await extra(2)
    const cached = await extra(3)
    expect(new Set([s.assetId, uncached, cached]).size).toBe(3)
    const post = (path: string, body: unknown) =>
      app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const earlier = await post(API.subtitleRecognize, { model, assetIds: [cached] })
    expect(earlier.status).toBe(200)
    const previous = (await earlier.json()) as { transcripts: Record<string, unknown[]> }

    s.entry.def.lookup = undefined
    s.entry.def.idempotent = false
    const submit = vi.spyOn(s.entry.def, 'submit')
    const remoteId = 'existing-task'
    const segments = [{ start: 0, end: 0.8, text: '已受理' }]
    const poll = vi.fn().mockResolvedValue({
      state: 'succeeded',
      outputs: [{ type: 'json', value: { segments } }],
    })
    s.entry.def.poll = poll
    if (action === 'refetch') {
      submit.mockResolvedValueOnce({ state: 'pending', remoteId, pollAfterMs: 0 })
      poll.mockRejectedValueOnce(new Error('查询中断'))
    } else {
      submit.mockRejectedValueOnce(new ProviderError('unknown', '连接中断', { outcome: 'unknown' }))
    }
    const failed = await s.call(app)
    expect(failed.status).toBe(422)
    const { recovery } = (await failed.json()) as { recovery: SubtitleRecognitionInfo }
    expect(submit).toHaveBeenCalledTimes(1)
    poll.mockClear()
    const body = {
      model,
      assetId: s.assetId,
      expected: recovery.expected,
      operation: action === 'refetch' ? { action } : { action, remoteId },
      cachedAssetIds: [uncached, cached, s.assetId],
    }
    const result = await post(API.subtitleRecover, body)
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({
      ok: true,
      transcripts: { [s.assetId]: segments, ...previous.transcripts },
    })
    expect((await post(API.subtitleRecover, body)).status).toBe(409)
    expect(poll.mock.calls.map(([id]) => id)).toEqual([remoteId])
    expect(submit).toHaveBeenCalledTimes(1)
    const files = readdirSync(join(s.dataDir, 'subtitle-recognition')).filter((f) =>
      f.endsWith('.json'),
    )
    expect(files).toHaveLength(2)
  },
)
