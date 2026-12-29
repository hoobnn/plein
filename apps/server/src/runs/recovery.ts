import { currentResult, type PleinDoc } from '@plein/doc'
import type {
  CanceledBy,
  CredentialLost,
  HeldReason,
  JobRecovery,
  RecoveryState,
} from '@plein/protocol'

import {
  type CallRecord,
  type CallReplay,
  credentialLostOf,
  type FailureStage,
  NodeRunError,
  stageOf,
} from '../plugins/provider-protocol'
import type { JobRow, JobStatus } from './store'

/**
 * 存在 jobs.recovery 里的恢复状态。界面上看到的 JobRecovery 由它、调用记录和画布现状合成：
 * 候选有没有被采用、平台能不能查询，都在读的时候判断
 */
export interface StoredRecovery {
  state?: RecoveryState
  replay?: CallReplay
  /** 运行中的视频实际发起过的调用，明确失败后仍保留。缺失时旧作业只续查已有回执。 */
  videoSubmissions?: string[]
  canceledBy?: CanceledBy
  /** 已收到停止请求，尚未写入取消终态；取回已取消作业时不会携带这个标记。 */
  cancelRequested?: true
  remoteId?: string
  note?: string
  held?: HeldReason
  resultIds?: string[]
  assets?: string[]
  dismissed?: true
  credentialLost?: CredentialLost
}

export function parseRecovery(raw: string | null | undefined): StoredRecovery {
  if (!raw) return {}
  try {
    return JSON.parse(raw) as StoredRecovery
  } catch {
    return {}
  }
}

function callMap(raw: string | null | undefined): Record<string, CallRecord> {
  try {
    return JSON.parse(raw ?? '{}') ?? {}
  } catch {
    return {}
  }
}

export function parseCalls(raw: string | null | undefined): CallRecord[] {
  return Object.values(callMap(raw))
}

/** 已完成的候选可以采用；余下调用仍须独立取回或核查。 */
function unfinished(call: CallRecord) {
  if (call.dismissed || call.state === 'done') return
  if (call.state === 'pending') return 'remote_pending'
  if (call.state === 'fetched') return 'fetch_failed'
  return 'submit_unknown'
}

/** 平台在恢复上的能力（按插件声明） */
export interface ProviderAbility {
  title: string
  poll: boolean
  /** 支持只按幂等键查询，无需提交。 */
  verify: boolean
  /** 原密钥失效时，重新提交确认里展示当前组 */
  currentCredentialLabel?: string
}

/** 用户取消、系统取消（删除画布或节点）用的中止原因 */
export const USER_CANCEL = Symbol('plein.cancel.user')
export const SYSTEM_CANCEL = Symbol('plein.cancel.system')

export function canceledByOf(reason: unknown): CanceledBy {
  return reason === SYSTEM_CANCEL ? 'system' : 'user'
}

/** 输入相对批准的计划变了：不提交，等重新审查 */
export function reviewError(reason: string) {
  return new NodeRunError('input_changed', `${reason}，没有提交；请重新查看实际输入后再生成`)
}

const STAGE_STATE: Record<FailureStage, RecoveryState> = {
  submit_unknown: 'submit_unknown',
  fetch_failed: 'fetch_failed',
  remote_failed: 'remote_failed',
  remote_canceled: 'remote_failed',
}

/** 任务结束时记下的恢复状态 */
export function recoveryAfter(
  status: JobStatus,
  err: unknown,
  calls: CallRecord[],
  extra: StoredRecovery = {},
): StoredRecovery | null {
  const out: StoredRecovery = { ...extra }
  const stage = stageOf(err)
  if (stage) out.state = STAGE_STATE[stage]
  const credentialLost = credentialLostOf(err)
  if (credentialLost) out.credentialLost = credentialLost
  // 用户取消过、平台随后也确认停下：仍记为用户取消
  if (stage === 'remote_canceled' && out.canceledBy !== 'user') out.canceledBy = 'remote'
  if ((err as { code?: string } | undefined)?.code === 'input_changed') out.state = 'review'
  const remoteId = (err as { remoteId?: string } | undefined)?.remoteId
  if (remoteId) out.remoteId = remoteId
  // 同批有一条成功或明确失败，都不能掩盖另一条已受理或提交状态未知的调用。
  const pending = calls.find((c) => unfinished(c))
  if (
    pending &&
    status !== 'running' &&
    status !== 'queued' &&
    (!out.state || out.state === 'stored' || out.state === 'adopted' || calls.length > 1)
  ) {
    out.state = unfinished(pending)
    if ('remoteId' in pending && pending.remoteId) out.remoteId = pending.remoteId
    else delete out.remoteId
  }
  return Object.keys(out).length ? out : null
}

/**
 * 任务面板里的恢复状态：
 * - 排队、运行中：平台已受理时是 remote_pending；
 * - 成功：看画布上这次的结果是不是当前采用的（adopted / stored）；
 * - 失败、取消：按记下的状态，补上平台能不能查询、能不能重新获取
 */
export function describeRecovery(
  row: JobRow,
  ctx: {
    doc?: PleinDoc
    provider?: ProviderAbility
    providerFor?(call: CallRecord): ProviderAbility | undefined
    multipleVideos?: boolean
  },
): { recovery?: JobRecovery; canceledBy?: CanceledBy } {
  const stored = parseRecovery(row.recovery)
  const records = callMap(row.calls)
  const calls = Object.values(records)
  const canceledBy =
    stored.canceledBy ?? (row.status === 'canceled' ? ('user' as const) : undefined)
  const base = {
    ...(canceledBy && row.status === 'canceled' ? { canceledBy } : {}),
  }
  const provider = ctx.provider
  const remoteOf = () =>
    stored.remoteId ??
    calls.flatMap((c) =>
      (c.state === 'pending' || c.state === 'fetched' || c.state === 'done') && c.remoteId
        ? [c.remoteId]
        : [],
    )[0]
  const common = (state: RecoveryState, call?: CallRecord, platform = provider): JobRecovery => {
    const remoteId = call ? ('remoteId' in call ? call.remoteId : undefined) : remoteOf()
    const credential = stored.credentialLost
      ? (call ?? calls.find((item) => item.credentialId))
      : undefined
    const credentialLabel = credential?.credentialLabel ?? credential?.credentialId?.slice(0, 8)
    return {
      state,
      ...(remoteId ? { remoteId } : {}),
      ...(platform ? { provider: platform.title } : {}),
      ...(stored.note ? { note: stored.note } : {}),
      ...(stored.dismissed ? { dismissed: true as const } : {}),
      ...(stored.credentialLost ? { credentialLost: stored.credentialLost } : {}),
      ...(credentialLabel ? { credentialLabel } : {}),
      ...(stored.credentialLost && platform?.currentCredentialLabel
        ? { currentCredentialLabel: platform.currentCredentialLabel }
        : {}),
    }
  }

  if (row.status === 'queued' || row.status === 'running') {
    const pending = calls.find((c) => c.state === 'pending' && !c.dismissed)
    if (pending?.state !== 'pending') return base
    return { ...base, recovery: { ...common('remote_pending'), remoteId: pending.remoteId } }
  }

  const el = ctx.doc?.get(row.node_id)
  const unresolved = (state: RecoveryState, call?: CallRecord): JobRecovery => {
    const platform = call && ctx.providerFor ? ctx.providerFor(call) : provider
    const detail = common(state, call, platform)
    if (state === 'submit_unknown')
      return {
        ...detail,
        verifiable: !!call && !!platform?.verify,
        attachable: !!call && !!platform?.poll && !!el && !!row.frozen,
        refetchable: !!call && !!platform?.verify && !!el && !!row.frozen,
        ...(ctx.doc && !el ? { note: '节点已删除' } : {}),
      }
    const hasBytes =
      call?.state === 'fetched' &&
      !call.outputs.some((o) => o.type === 'file' && 'dropped' in o && o.dropped)
    const canPoll = !!platform?.poll && !!detail.remoteId
    const expired = stored.note?.includes('平台不支持重新查询')
    const refetchable = !!call && !!el && !!row.frozen && (canPoll || (hasBytes && !expired))
    return {
      ...detail,
      refetchable,
      ...(ctx.doc && !el ? { note: '节点已删除，无法重新获取' } : {}),
      ...(el && !refetchable && !stored.note ? { note: '平台不支持重新查询，结果无法再取回' } : {}),
    }
  }
  // 也修正旧版本已将部分成功写作 adopted / stored 的作业。核查时不借用已完成条目的 ID。
  const pending = Object.entries(records)
    .flatMap(([callKey, call], index) => {
      const state = unfinished(call)
      if (!state) return []
      const slot = row.node_type === 'plein/video' && /#(\d+)$/.exec(callKey)
      const position = (slot ? Number(slot[1]) : index) + 1
      return [{ ...unresolved(state, call), callKey, position }]
    })
    .sort((a, b) => a.position - b.position)
  if (
    pending.length &&
    !stored.dismissed &&
    (stored.state !== 'remote_failed' || calls.length > 1 || row.node_type === 'plein/video')
  ) {
    const { callKey: _key, position: _position, ...first } = pending[0]!
    return {
      ...base,
      recovery: {
        ...first,
        ...(ctx.multipleVideos || calls.length > 1 || _position > 1 ? { calls: pending } : {}),
        ...(stored.resultIds?.length ? { resultIds: stored.resultIds } : {}),
      },
    }
  }

  if (stored.state === 'stored' || stored.state === 'adopted' || row.status === 'succeeded') {
    const mine = (el?.results ?? []).filter((r) => r.runId === row.id).map((r) => r.id)
    const resultIds = mine.length ? mine : (stored.resultIds ?? [])
    if (!resultIds.length && !stored.assets?.length) {
      // 早于恢复状态的成功任务、结果已被清掉：不给状态
      if (!stored.state) return base
    }
    // 文档暂不可读时保留入库事实，不能推断节点已被删除。
    if (!ctx.doc)
      return {
        ...base,
        recovery: {
          ...common(stored.state === 'adopted' ? 'adopted' : 'stored'),
          resultIds,
          ...(stored.held ? { held: stored.held } : {}),
          ...(stored.assets?.length ? { assets: stored.assets } : {}),
        },
      }
    // 旧文档的首个待采用候选可能没有 adopted 字段，不能用“默认最新”覆盖入库记录。
    const adopted =
      !!el &&
      (stored.state !== 'stored' || typeof el.adopted === 'string') &&
      currentResult(el)?.runId === row.id
    if (adopted) return { ...base, recovery: { ...common('adopted'), resultIds } }
    return {
      ...base,
      recovery: {
        ...common('stored'),
        resultIds,
        held: el ? (stored.held ?? (stored.assets ? undefined : 'superseded')) : 'node_deleted',
        ...(stored.assets?.length ? { assets: stored.assets } : {}),
      },
    }
  }

  if (!stored.state) return base
  const state = stored.state
  if (state === 'submit_unknown' || state === 'fetch_failed' || state === 'remote_pending')
    return { ...base, recovery: unresolved(state) }
  return { ...base, recovery: common(state) }
}
