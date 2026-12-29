import { canonicalHash } from '../hash'
import { sequenceNode } from '@plein/nodes'
import { ProviderError } from '@plein/plugin-sdk'
import { z } from 'zod'

import type { CallRecord } from '../plugins/provider-protocol'
import {
  COMPOSITION_REVISION,
  V2_KEY_PREFIX,
  cacheParams,
  contentInputs,
  v2InputKey,
} from '../runs/cache-key'
import type { DB } from '../storage/db'
import { legacySubtitleJobs } from './store'

const frozenSchema = z.object({
  params: z.record(z.string(), z.unknown()),
  inputs: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
  inputHash: z.string().startsWith(V2_KEY_PREFIX),
})
const doneSchema = z.object({
  state: z.literal('done'),
  remoteId: z.string().optional(),
  result: z.object({
    outputs: z.array(
      z.union([
        z.object({ type: z.literal('text'), text: z.string() }),
        z.object({ type: z.literal('json'), value: z.unknown() }),
      ]),
    ),
    assets: z.array(z.never()),
  }),
})
const parse = (raw: string | null): unknown => {
  try {
    return JSON.parse(raw ?? '')
  } catch {
    return undefined
  }
}

/**
 * 只读旧序列任务。v2 输入哈希必须按当前模型/Provider插件版本精确重算一致。
 * 现行生产键对序列保留 source、剥掉固定溯源字段；现行与序列锚定修复前的编码都兼容，
 * 并保留旧迁移代码只剥 source 的读法。只使用冻结参数重算，不把新增默认值灌回历史快照。
 * 再按旧执行器的完整 audio 请求（含 mime）核对 call key；不从文件名或字幕文本猜测来源。
 */
export function legacySubtitleRecord(
  db: DB,
  request: {
    ownerId: string
    assetId: string
    model: string
    modelVersion?: string
    pluginVersion: string
  },
): { record: CallRecord; jobId: string } | undefined {
  const { ownerId, assetId, model, modelVersion, pluginVersion } = request
  let unresolved = false
  let unresolvedJob = ''
  const rows = legacySubtitleJobs(db, ownerId)
  for (const row of rows) {
    const frozen = frozenSchema.safeParse(parse(row.frozen))
    if (
      !frozen.success ||
      frozen.data.params.model !== model ||
      frozen.data.params.asrTiming !== true
    )
      continue
    const snapshot = frozen.data
    const omit = row.omit ? z.array(z.string()).safeParse(parse(row.omit)) : undefined
    if (omit && !omit.success) continue
    // 生成键内容投影随生产代码走：序列保留 source，只剥输出口、连线、候选等溯源字段。
    // 原来的两种历史读法继续保留：原样快照，以及旧迁移代码只剥 source。
    const inputEncodings = [
      contentInputs(snapshot.inputs, true),
      snapshot.inputs,
      Object.fromEntries(
        Object.entries(snapshot.inputs).map(([port, values]) => [
          port,
          values.map(({ source: _source, ...v }) => v),
        ]),
      ),
    ]
    // 更新本地合成器会使旧 MP4 失效，但同一音频已经确认的识别结果仍可使用。
    const identity = { ref: model, version: modelVersion, plugin: pluginVersion }
    const params = cacheParams(snapshot.params, omit?.data ?? [])
    const matches = inputEncodings.some((inputs) => {
      const content = { type: 'plein/sequence', version: sequenceNode.version, params, inputs }
      return (
        snapshot.inputHash === v2InputKey(content, identity) ||
        snapshot.inputHash ===
          v2InputKey({ ...content, compositionRevision: COMPOSITION_REVISION }, identity)
      )
    })
    if (!matches) continue
    const calls = z.record(z.string(), z.unknown()).safeParse(parse(row.calls))
    if (!calls.success) continue
    for (const value of snapshot.inputs.dialogue ?? []) {
      if (value.type !== 'audio' || value.assetId !== assetId) continue
      const prefix = `${canonicalHash({
        capability: 'audio.transcribe',
        model,
        input: { audio: { assetId, kind: 'audio', mime: value.mime } },
      })}#`
      for (const [key, record] of Object.entries(calls.data)) {
        if (!key.startsWith(prefix) || !/^\d+$/.test(key.slice(prefix.length))) continue
        const done = doneSchema.safeParse(record)
        if (done.success) return { record: done.data, jobId: row.id }
        const state = (record as { state?: unknown } | null)?.state
        if (
          state === 'unknown' ||
          state === 'submitting' ||
          state === 'pending' ||
          state === 'fetched'
        ) {
          unresolved = true
          unresolvedJob = row.id
        }
      }
    }
  }
  if (unresolved)
    throw new ProviderError(
      'unknown',
      `这段音频有尚未核查完成的历史识别任务（${unresolvedJob}），请在任务面板核查该原任务；不会再次提交识别`,
      { outcome: 'unknown', retryable: false },
    )
  return undefined
}
