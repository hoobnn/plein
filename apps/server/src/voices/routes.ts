import { Readable } from 'node:stream'
import { type AssetRef, type VoiceCreationResult, ProviderError } from '@plein/plugin-sdk'
import { API, CreateVoice, UpdateVoice, type Voice } from '@plein/protocol'
import { Hono } from 'hono'
import { parseJsonBody } from '../http/validation'
import type { AssetStore } from '../assets/store'
import type { AuthEnv } from '../auth'
import { credentialFingerprint as fingerprintOf } from '../plugins/config-store'
import type { PluginHost } from '../plugins/host'
import { executionOutcome } from '../plugins/provider-protocol'
import { generatedVoiceId, type StoredVoice, type VoiceStore } from './store'

/** 同一音色两次查状态至少隔这么久，列表反复拉取时不刷平台接口 */
const STATUS_INTERVAL = 15_000

const providerError = (err: unknown) =>
  err instanceof ProviderError ? err : new ProviderError('unknown', (err as Error).message)

/**
 * 我的音色：上传样本在平台上复刻，或登记平台上已有的音色。
 * 训练状态不另起后台任务：拉列表时顺手查训练中的音色，重启后也能接着查。
 */
export function voiceRoutes(deps: { voices: VoiceStore; host: PluginHost; assets: AssetStore }) {
  const { voices, host, assets } = deps
  const notFound = { error: 'not_found', message: '音色不存在' }
  const forbidden = { error: 'forbidden', message: '只读成员不能修改音色' }
  // 同一训练也可能有定时轮询和手动刷新并发。用请求身份排序，避免同一毫秒内撞号。
  const checks = new Map<string, { trainingId: string; at: number }>()
  function startCheck(voice: StoredVoice) {
    const check = { trainingId: voice.trainingId, at: Date.now() }
    checks.set(voice.id, check)
    return check
  }

  /** 密钥状态只反映读取当下，不写回音色，避免配置恢复后留下过期标记。 */
  const withCredentialState = ({ trainingId: _, ...voice }: StoredVoice): Voice => {
    if (!voice.credentialId) return { ...voice, credentialState: null }
    const credential = host.configs.credential(voice.provider, voice.credentialId)
    if (!credential) return { ...voice, credentialState: 'missing' }
    const replaced =
      !!voice.credentialFingerprint &&
      fingerprintOf(credential.secrets) !== voice.credentialFingerprint
    return { ...voice, credentialState: replaced ? 'replaced' : 'ok' }
  }

  async function savePreview(
    owner: string,
    voice: StoredVoice,
    state: VoiceCreationResult,
    check: ReturnType<typeof startCheck>,
  ): Promise<StoredVoice> {
    if (!state.preview) return voice
    try {
      const asset = await assets.ingest(owner, Readable.from([state.preview.data]), {
        mime: state.preview.mime,
        name: `${voice.name}-试听`,
      })
      if (checks.get(voice.id) !== check) return voices.get(owner, voice.id) ?? voice
      return voices.setPreview(owner, voice, asset.id) ?? voice
    } catch {
      // 音色已经在远端创建，试听保存失败不能丢失 ID 或诱发重复创建。
      return voices.get(owner, voice.id) ?? voice
    }
  }

  async function refresh(owner: string, voice: StoredVoice, force = false): Promise<StoredVoice> {
    if (
      voice.status !== 'training' &&
      !(force && voice.source !== 'register' && voice.provider === 'doubao/speech')
    )
      return voice
    const last = checks.get(voice.id)
    if (!force && last?.trainingId === voice.trainingId && Date.now() - last.at < STATUS_INTERVAL)
      return voice
    const check = startCheck(voice)
    try {
      const state = await host.voiceStatus(
        voice.provider,
        owner,
        voice.voiceId,
        AbortSignal.timeout(20_000),
        voice.credentialId ?? undefined,
        voice.credentialFingerprint ?? undefined,
        voice.credentialLabel ?? undefined,
        voice.name,
      )
      if (!state || checks.get(voice.id) !== check) return voices.get(owner, voice.id) ?? voice
      const updated = voices.setStatus(
        owner,
        voice,
        state.status,
        state.status === 'failed' ? state.message : null,
      )
      if (!updated || updated.trainingId !== voice.trainingId) return updated ?? voice
      return savePreview(owner, updated, state, check)
    } catch (err) {
      if (checks.get(voice.id) !== check) return voices.get(owner, voice.id) ?? voice
      // 查不到状态不等于训练失败，保持训练中，把原因带给界面
      return (
        voices.setStatus(
          owner,
          voice,
          voice.status,
          `查询训练状态失败：${providerError(err).message}`,
        ) ?? voice
      )
    }
  }

  return new Hono<AuthEnv>()
    .get(API.voices, async (c) => {
      const owner = c.var.principal.id
      const result = await Promise.all(voices.list(owner).map((v) => refresh(owner, v)))
      return c.json(result.map(withCredentialState))
    })
    .post(API.voices, async (c) => {
      if (c.var.principal.role === 'viewer') return c.json(forbidden, 403)
      const body = await parseJsonBody(c.req, CreateVoice)
      if (!body.success) return c.json({ error: 'invalid', message: body.error.message }, 400)
      const owner = c.var.principal.id
      const input = body.data
      const { provider, name, sampleAssetId, gender, age } = input
      const mode = input.mode ?? (sampleAssetId ? 'clone' : 'register')
      const fields = { provider, name, gender, age, sampleAssetId, source: mode }
      if (mode === 'register') {
        return c.json(
          withCredentialState(
            voices.save(owner, {
              ...fields,
              voiceId: input.voiceId,
              status: 'ready',
              message: null,
            }),
          ),
          201,
        )
      }
      const spec = mode === 'design' ? host.voiceDesign(provider) : host.voiceClone(provider)
      if (!spec)
        return c.json(
          {
            error: 'invalid',
            message: `平台 ${provider} 不支持${mode === 'design' ? '音色设计' : '声音复刻'}`,
          },
          400,
        )
      const custom = mode === 'clone' && input.idMode === 'custom'
      if (custom && !host.voiceClone(provider)?.customId)
        return c.json({ error: 'invalid', message: '该平台不支持此自定义 ID 模式' }, 400)
      const voiceId =
        spec.voiceId === 'slot' && !custom ? input.voiceId : input.voiceId || generatedVoiceId()
      if (!voiceId)
        return c.json({ error: 'invalid', message: '请填写控制台分配的音色槽位 ID' }, 400)
      const credential = host.configs.credential(provider)
      const credentialId = credential?.id
      const credentialFingerprint = credential ? fingerprintOf(credential.secrets) : undefined
      const credentialLabel = credential?.label
      const ref = (id: string | null, kind: 'audio' | 'image'): AssetRef | undefined => {
        if (!id) return undefined
        const asset = assets.get(owner, id)
        if (!asset || asset.kind !== kind)
          throw new ProviderError(
            'invalid_input',
            kind === 'image' ? '角色图片不存在或无权访问' : '复刻样本须为资产库里的音频',
          )
        return { assetId: asset.id, kind, mime: asset.mime }
      }
      let acceptedVoiceId: string | undefined
      try {
        const signal = AbortSignal.timeout(180_000)
        const state =
          mode === 'design'
            ? await host.designVoice(
                provider,
                owner,
                {
                  voiceId,
                  prompt: input.prompt,
                  previewText: input.previewText,
                  image: ref(input.imageAssetId, 'image'),
                  language: input.language,
                },
                signal,
                credentialId,
                credentialFingerprint,
                credentialLabel,
              )
            : await host.cloneVoice(
                provider,
                owner,
                {
                  voiceId,
                  sample: ref(sampleAssetId, 'audio')!,
                  idMode: input.idMode,
                  noiseReduction: input.noiseReduction,
                  volumeNormalization: input.volumeNormalization,
                  language: input.language,
                  previewText: input.previewText,
                  promptSample: ref(input.promptSampleAssetId, 'audio'),
                  promptText: input.promptText,
                },
                signal,
                credentialId,
                credentialFingerprint,
                credentialLabel,
              )
        acceptedVoiceId = state.voiceId ?? voiceId
        const voice = voices.save(owner, {
          ...fields,
          voiceId: acceptedVoiceId,
          status: state.status,
          message: state.status === 'failed' ? state.message : null,
          credentialId,
          credentialFingerprint,
          credentialLabel,
        })
        return c.json(
          withCredentialState(await savePreview(owner, voice, state, startCheck(voice))),
          201,
        )
      } catch (err) {
        const e = providerError(err)
        if (!acceptedVoiceId && e.outcome === 'unknown') {
          try {
            const voice = voices.save(owner, {
              ...fields,
              voiceId,
              status: 'training',
              message: `平台暂时没回结果，音色可能已经创建。请先到平台确认音色 ${voiceId}，不要重复创建：${e.message}`,
              credentialId,
              credentialFingerprint,
              credentialLabel,
            })
            return c.json(withCredentialState(voice), 201)
          } catch {
            // The platform may have created the voice even though its local recovery row could not be saved.
          }
        }
        const outcome = acceptedVoiceId ? 'submitted' : executionOutcome(e)
        return c.json(
          {
            error: e.code,
            message: acceptedVoiceId
              ? '平台已返回音色，本机未能保存记录，请先按音色 ID 核对'
              : e.message,
            ...(outcome
              ? { execution_outcome: outcome, provider, voice_id: acceptedVoiceId ?? voiceId }
              : {}),
          },
          e.code === 'invalid_input' ? 400 : 422,
        )
      }
    })
    .patch('/api/voices/:id', async (c) => {
      if (c.var.principal.role === 'viewer') return c.json(forbidden, 403)
      const body = await parseJsonBody(c.req, UpdateVoice)
      if (!body.success) return c.json({ error: 'invalid', message: body.error.message }, 400)
      const voice = voices.update(c.var.principal.id, c.req.param('id'), body.data)
      return voice ? c.json(withCredentialState(voice)) : c.json(notFound, 404)
    })
    .post('/api/voices/:id/refresh', async (c) => {
      const owner = c.var.principal.id
      const voice = voices.get(owner, c.req.param('id'))
      if (!voice) return c.json(notFound, 404)
      return c.json(withCredentialState(await refresh(owner, voice, true)))
    })
    .delete('/api/voices/:id', (c) => {
      if (c.var.principal.role === 'viewer') return c.json(forbidden, 403)
      if (!voices.remove(c.var.principal.id, c.req.param('id'))) return c.json(notFound, 404)
      checks.delete(c.req.param('id'))
      return c.body(null, 204)
    })
}
