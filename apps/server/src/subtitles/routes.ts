import { canonicalHash } from '../hash'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseModelRef,
  ProviderError,
  type ProviderCallResult,
  type TranscriptSegment,
} from '@plein/plugin-sdk'
import {
  API,
  type CredentialLost,
  SubtitleRecognizeRequest,
  SubtitleRecognitionLookup,
  SubtitleRecoverRequest,
  type SubtitleRecognitionInfo,
  type SubtitleRecognizeResult,
  type SubmissionAudit,
} from '@plein/protocol'
import { Hono } from 'hono'
import { parseJsonBody } from '../http/validation'
import { firstOwnerId, type AuthEnv } from '../auth'
import { adoptLocalCallOutputs } from '../assets/output-spool'
import type { AssetStore } from '../assets/store'
import { credentialFingerprint as fingerprintOf } from '../plugins/config-store'
import type { PluginHost } from '../plugins/host'
import { canPoll, executionOutcome, type CallRecord } from '../plugins/provider-protocol'
import type { DB } from '../storage/db'
import { legacySubtitleRecord } from './legacy'
import { readRecord, writeRecord } from './journal'

function segmentsOf(result: ProviderCallResult) {
  return result.outputs
    .flatMap((o) => {
      if (o.type !== 'json') return []
      const value = o.value as { segments?: unknown }
      return Array.isArray(value?.segments) ? value.segments : []
    })
    .filter(
      (s): s is TranscriptSegment =>
        typeof s?.start === 'number' &&
        Number.isFinite(s.start) &&
        s.start >= 0 &&
        typeof s?.end === 'number' &&
        Number.isFinite(s.end) &&
        s.end > s.start &&
        typeof s?.text === 'string' &&
        !!s.text.trim(),
    )
}

/** 音频内容哈希 + 平台插件版本 + 模型合同决定识别缓存；文案修订、混音、再次导出不重提。 */
export function subtitleRoutes({
  db,
  host,
  assets,
  dataDir,
}: {
  db: DB
  host: PluginHost
  assets: AssetStore
  dataDir: string
}) {
  const root = join(dataDir, 'subtitle-recognition')
  mkdirSync(root, { recursive: true })
  const pending = new Map<string, Promise<TranscriptSegment[]>>()
  const describe = (ownerId: string, assetId: string, model: string) => {
    const ref = parseModelRef(model)
    const provider = ref && host.registry.providers.get(ref.provider)
    const spec = provider?.def.models.find((m) => m.id === ref?.model)
    const version = provider && host.registry.plugin(provider.plugin)?.manifest.version
    if (!provider || !spec || !spec.capabilities.includes('audio.transcribe'))
      throw new ProviderError('invalid_input', '所选模型不支持带时间戳的语音识别')
    const location = (ownerId: string) => {
      // 厂商分组和独立识别节点的语言控件都不改变字幕请求，不能让它们使已有字幕缓存失效。
      const { vendor: _vendor, transcriptionLanguage: _language, ...content } = spec
      const key = canonicalHash({
        ownerId,
        assetId,
        model,
        version,
        spec: content,
        adapter: 'subtitle-recognition-v1',
      })
      return { key, file: join(root, `${key}.json`), journalOwner: ownerId }
    }
    let source = location(ownerId)
    if (ownerId !== 'local') {
      const legacy = location('local')
      const inFlight = pending.has(legacy.key)
      if ((inFlight || existsSync(legacy.file)) && ownerId === firstOwnerId(db)) {
        const current = readRecord(source.file)
        const old = readRecord(legacy.file)
        // Preserve the original request key for polls, including work queued before its first journal write.
        if (!current?.record && (inFlight || old?.record || (!current && old))) source = legacy
      }
    }
    return { ...source, provider, spec, version }
  }
  const credentialLost = (providerId: string, record: CallRecord): CredentialLost | undefined => {
    if (!record.credentialId) return undefined
    const credential = host.configs.credential(providerId, record.credentialId)
    const voice = record.credentialSource === 'voice' ? record.credentialVoice : undefined
    if (!credential) return { reason: 'missing', ...(voice ? { voice } : {}) }
    if (
      record.credentialFingerprint &&
      fingerprintOf(credential.secrets) !== record.credentialFingerprint
    )
      return { reason: 'replaced', ...(voice ? { voice } : {}) }
    return undefined
  }
  const info = (
    ownerId: string,
    assetId: string,
    model: string,
  ): SubtitleRecognitionInfo | null => {
    const context = describe(ownerId, assetId, model)
    const stored = readRecord(context.file)
    const record = stored?.record
    if (!record || record.state === 'done' || stored?.dismissed) return null
    const lost = credentialLost(context.provider.def.id, record)
    const pollable = canPoll(context.provider.def, context.spec, 'audio.transcribe')
    const currentCredentialLabel = lost
      ? host.configs.credential(context.provider.def.id)?.label
      : undefined
    const credentialLabel = record.credentialLabel ?? record.credentialId?.slice(0, 8) ?? '默认'
    const state =
      record.state === 'pending'
        ? 'remote_pending'
        : record.state === 'fetched'
          ? 'fetch_failed'
          : 'submit_unknown'
    return {
      model,
      assetId,
      expected: canonicalHash(record),
      submissionHistory: (stored.audit ?? []).map((event) => ({
        id: event.id,
        at: event.at,
        callKey: event.callKey,
        kind: event.kind,
        attemptId: event.attemptId,
        requestId: event.requestId,
        logId: event.logId,
        httpStatus: event.httpStatus,
        remoteId: event.remoteId,
        previousState: event.previousState,
        previousAt: event.previousAt,
      })),
      recovery: {
        state,
        attachable: pollable,
        refetchable: (record.state === 'pending' && pollable) || record.state === 'fetched',
        ...(lost ? { credentialLost: lost, credentialLabel } : {}),
        ...(currentCredentialLabel ? { currentCredentialLabel } : {}),
        ...('remoteId' in record && record.remoteId ? { remoteId: record.remoteId } : {}),
        note: lost
          ? lost.reason === 'missing'
            ? `原来的 Key「${credentialLabel}」已删除，无法取回之前的结果。为避免重复计费没有自动重新提交。`
            : `原来的 Key「${credentialLabel}」已被替换，暂时无法取回结果。把这组 Key 改回原来的内容后可重新获取；不需要原结果的话，可以用当前 Key 重新提交（会再次计费）。`
          : state === 'submit_unknown'
            ? pollable
              ? '提交状态未知，请先在平台核查。可填平台任务 ID 续查，或确认未受理后再重新提交。'
              : '提交状态未知，请先在平台核查，确认未受理后再重新提交。'
            : '平台已受理，重新获取只续查或复用已返回结果。',
      },
    }
  }
  const recognize = (ownerId: string, assetId: string, model: string, resumeKey?: string) => {
    const { key, file, spec, version, journalOwner } = describe(ownerId, assetId, model)
    const active = pending.get(key)
    if (active) return active
    const work = assets.activity
      .run(async () => {
        let stored = readRecord(file) ?? { assetId, model }
        // 续查在读取记录和调用平台之间不能回退到首次提交路径。
        if (
          resumeKey !== undefined &&
          (key !== resumeKey ||
            (stored.record?.state !== 'pending' && stored.record?.state !== 'fetched'))
        )
          throw new ProviderError('invalid_input', '原识别记录已变化，未重新提交')
        if (stored.dismissed) {
          // 再次识别表示用户要重新处理；保留原调用作证据，同时让恢复操作重新可见。
          stored = { ...stored, dismissed: undefined }
          writeRecord(file, stored)
        }
        let record = stored.record ?? undefined
        if (record && journalOwner === 'local' && ownerId !== 'local')
          adoptLocalCallOutputs(record, ownerId, `subtitle-${key}`, key)
        if (!record && !stored.confirmedReset && version) {
          const legacy = legacySubtitleRecord(db, {
            ownerId,
            assetId,
            model,
            modelVersion: spec.version,
            pluginVersion: version,
          })
          if (legacy) {
            stored = { assetId, model, record: legacy.record, migratedFrom: legacy.jobId }
            writeRecord(file, stored)
            record = legacy.record
          }
        }
        const result = await host.call(
          'audio.transcribe',
          model,
          {
            audio: { assetId, kind: 'audio' },
          },
          {
            ownerId,
            journal: {
              store: {
                id: `subtitle-${key}`,
                get: () => record,
                set: (_key, value, audit) => {
                  // 先落盘再确认状态；即使进程退出，submitting/remoteId 也不会被遗忘后重新提交。
                  const next = {
                    ...stored,
                    assetId,
                    model,
                    record: value,
                    ...(audit ? { audit: [...(stored.audit ?? []), audit] } : {}),
                  }
                  writeRecord(file, next)
                  stored = next
                  record = value
                },
                // host 只在平台明确拒绝、尚未受理时删除；unknown/pending 始终保留。
                delete: () => {
                  const next = { ...stored, record: null, confirmedReset: true }
                  writeRecord(file, next)
                  stored = next
                  record = undefined
                },
              },
              key,
            },
          },
        )
        const segments = segmentsOf(result)
        if (!segments.length)
          throw new ProviderError(
            'unavailable',
            '语音识别没有返回有效时间戳；可切换模型，或按台词创建字幕后手动校时',
          )
        return segments
      })
      .finally(() => pending.delete(key))
    pending.set(key, work)
    return work
  }
  return new Hono<AuthEnv>()
    .get(API.subtitleRecognition, (c) => {
      const body = SubtitleRecognitionLookup.safeParse(c.req.query())
      if (!body.success) return c.json({ error: 'invalid', message: '查询参数不合法' }, 400)
      if (assets.get(c.var.principal.id, body.data.assetId)?.kind !== 'audio')
        return c.json({ error: 'not_found', message: '音频素材不存在' }, 404)
      try {
        return c.json(info(c.var.principal.id, body.data.assetId, body.data.model))
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        return c.json({ error: error.code, message: error.message }, 422)
      }
    })
    .post(API.subtitleRecover, async (c) => {
      const owner = c.var.principal.id
      if (c.var.principal.role === 'viewer')
        return c.json({ error: 'forbidden', message: '只读成员不能恢复识别任务' }, 403)
      const body = await parseJsonBody(c.req, SubtitleRecoverRequest)
      if (!body.success) return c.json({ error: 'invalid', message: '恢复参数不合法' }, 400)
      const { model, assetId, expected, operation, confirmedNotAccepted, cachedAssetIds } =
        body.data
      const transcripts: SubtitleRecognizeResult['transcripts'] = {}
      let resuming = false
      if (assets.get(owner, assetId)?.kind !== 'audio')
        return c.json({ error: 'not_found', message: '音频素材不存在' }, 404)
      try {
        const context = describe(owner, assetId, model)
        if (pending.has(context.key))
          return c.json({ error: 'busy', message: '识别尚在进行，请等待结束后再恢复' }, 409)
        const result = await assets.activity.run(async () => {
          if (pending.has(context.key)) return 'busy' as const
          const stored = readRecord(context.file)
          const record = stored?.record
          if (!stored || !record || canonicalHash(record) !== expected) return 'changed' as const
          const audit = (kind: SubmissionAudit['kind']): SubmissionAudit => ({
            id: randomUUID(),
            at: Date.now(),
            callKey: context.key,
            kind,
            ...record.trace,
            previousState: record.state,
            ...('at' in record ? { previousAt: record.at } : {}),
            ...(operation.action === 'attach' ? { remoteId: operation.remoteId } : {}),
          })
          if (operation.action === 'attach') {
            if (
              !canPoll(context.provider.def, context.spec, 'audio.transcribe') ||
              (record.state !== 'unknown' && record.state !== 'submitting')
            )
              return 'invalid' as const
            writeRecord(context.file, {
              ...stored,
              record: {
                state: 'pending',
                remoteId: operation.remoteId,
                ...(record.trace ? { trace: record.trace } : {}),
                ...(record.provider ? { provider: record.provider } : {}),
                ...(record.credentialId ? { credentialId: record.credentialId } : {}),
                ...(record.credentialFingerprint
                  ? { credentialFingerprint: record.credentialFingerprint }
                  : {}),
                ...(record.credentialLabel ? { credentialLabel: record.credentialLabel } : {}),
                ...(record.credentialSource ? { credentialSource: record.credentialSource } : {}),
                ...(record.credentialVoice ? { credentialVoice: record.credentialVoice } : {}),
              },
              audit: [...(stored.audit ?? []), audit('manual_attach')],
              history: [...(stored.history ?? []), { record, at: Date.now(), action: 'attach' }],
            })
          } else if (operation.action === 'resubmit') {
            const credentialResubmit = credentialLost(context.provider.def.id, record)
            if (credentialResubmit?.voice) return { voice: credentialResubmit.voice } as const
            if (credentialResubmit && operation.credentialChange !== true)
              return 'credential_confirm' as const
            const unknownResubmit =
              confirmedNotAccepted && (record.state === 'unknown' || record.state === 'submitting')
            if (!unknownResubmit && !credentialResubmit) return 'invalid' as const
            writeRecord(context.file, {
              ...stored,
              record: null,
              confirmedReset: true,
              dismissed: undefined,
              audit: [...(stored.audit ?? []), audit('manual_resubmit')],
              history: [
                ...(stored.history ?? []),
                {
                  record,
                  at: Date.now(),
                  action: credentialResubmit ? 'credential_lost' : 'confirmed_not_accepted',
                },
              ],
            })
          } else if (operation.action === 'dismiss') {
            if (!credentialLost(context.provider.def.id, record)) return 'invalid' as const
            writeRecord(context.file, {
              ...stored,
              dismissed: true,
              audit: [...(stored.audit ?? []), audit('manual_dismiss')],
              history: [...(stored.history ?? []), { record, at: Date.now(), action: 'dismiss' }],
            })
          } else if (
            operation.action !== 'refetch' ||
            (record.state !== 'pending' && record.state !== 'fetched')
          )
            return 'invalid' as const
          if (cachedAssetIds && operation.action !== 'dismiss') {
            // 旧调用方仅登记操作；精剪续查也只允许操作这一个目标。
            // resubmit 仍由显式识别入口执行，恢复接口本身不发起新提交。
            if (operation.action !== 'resubmit') {
              resuming = true
              transcripts[assetId] = await recognize(owner, assetId, model, context.key)
            }
            for (const id of new Set(cachedAssetIds)) {
              if (id === assetId || assets.get(owner, id)?.kind !== 'audio') continue
              const cached = readRecord(describe(owner, id, model).file)?.record
              if (cached?.state !== 'done') continue
              const segments = segmentsOf(cached.result)
              if (segments.length) transcripts[id] = segments
            }
          }
          return 'ok' as const
        })
        if (typeof result === 'object')
          return c.json(
            {
              error: 'invalid',
              message: `音色「${result.voice}」所属的 Key 已失效，请改用其他音色或重新复刻后再运行`,
            },
            400,
          )
        if (result === 'credential_confirm')
          return c.json(
            { error: 'invalid', message: '原来的 Key 已不可用，重新提交需要确认改用当前 Key' },
            400,
          )
        if (result === 'changed')
          return c.json({ error: 'conflict', message: '识别记录已变化，请重新查看状态' }, 409)
        if (result === 'busy')
          return c.json({ error: 'busy', message: '识别尚在进行，请稍后恢复' }, 409)
        if (result === 'invalid')
          return c.json(
            { error: 'invalid', message: '当前状态不支持此操作；重新提交须先确认平台未受理' },
            400,
          )
        return c.json({ ok: true, ...(cachedAssetIds ? { transcripts } : {}) })
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        return c.json(
          {
            error: error.code,
            message: error.message,
            ...(resuming ? { recovery: info(owner, assetId, model) } : {}),
          },
          422,
        )
      }
    })
    .post(API.subtitleRecognize, async (c) => {
      const p = c.var.principal
      if (p.role === 'viewer')
        return c.json({ error: 'forbidden', message: '只读成员不能识别字幕' }, 403)
      const body = await parseJsonBody(c.req, SubtitleRecognizeRequest)
      if (!body.success) return c.json({ error: 'invalid', message: '识别参数不合法' }, 400)
      const ids = [...new Set(body.data.assetIds)]
      if (ids.some((id) => assets.get(p.id, id)?.kind !== 'audio'))
        return c.json({ error: 'not_found', message: '音频素材不存在' }, 404)
      let activeAsset: string | undefined
      const completedAssetIds: string[] = []
      try {
        // 顺序提交便于平台限流与逐条恢复；重复请求复用同一条在途 promise。
        const transcripts: SubtitleRecognizeResult['transcripts'] = {}
        for (const id of ids) {
          activeAsset = id
          transcripts[id] = await recognize(p.id, id, body.data.model)
          completedAssetIds.push(id)
        }
        return c.json({ transcripts } satisfies SubtitleRecognizeResult)
      } catch (error) {
        let recovery: SubtitleRecognitionInfo | null = null
        let outcome = executionOutcome(error)
        try {
          if (activeAsset) {
            const record = readRecord(describe(p.id, activeAsset, body.data.model).file)?.record
            if (record)
              outcome =
                record.state === 'unknown' || record.state === 'submitting'
                  ? 'unknown'
                  : 'submitted'
            recovery = info(p.id, activeAsset, body.data.model)
          }
        } catch {
          /* 原始错误优先 */
        }
        if (!outcome && completedAssetIds.length) outcome = 'submitted'
        if (!(error instanceof ProviderError) && !outcome) throw error
        return c.json(
          {
            error: error instanceof ProviderError ? error.code : 'failed',
            message:
              error instanceof ProviderError
                ? error.message
                : '识别任务的本地记录保存失败，请核对原任务',
            outcome: error instanceof ProviderError ? error.outcome : undefined,
            ...(outcome
              ? {
                  execution_outcome: outcome,
                  asset_id: activeAsset,
                  model: body.data.model,
                  completed_asset_ids: completedAssetIds,
                }
              : {}),
            recovery,
          },
          422,
        )
      }
    })
}
