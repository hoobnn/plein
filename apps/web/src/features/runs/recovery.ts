import type { BatchItem, CanceledBy, HeldReason, JobInfo, JobRecovery } from '@plein/protocol'

/** 任务恢复状态的说法：一句话现状、补充说明和提示色；不需要提示时为 null */
export interface RecoveryView {
  title: string
  detail?: string
  tone: 'warning' | 'danger' | 'muted'
}

const HELD: Record<HeldReason, string> = {
  canceled: '取消后才返回',
  input_changed: '提交后输入改过',
  node_deleted: '节点已删除，只留在执行记录里',
  superseded: '节点已有更新的结果',
  candidate_only: '仅生成候选，保留原采用结果',
  adopted_during_run: '生成期间采用了别的结果，这次结果只进候选',
}

export const CANCELED_BY: Record<CanceledBy, string> = {
  user: '已取消',
  remote: '平台取消了任务',
  system: '已停止（画布或节点已删除）',
}

export function credentialNote(recovery: JobRecovery): string | undefined {
  const lost = recovery.credentialLost
  if (!lost) return undefined
  const reason = lost.reason === 'missing' ? '已删除' : '已被替换'
  const label = recovery.credentialLabel ?? '原组'
  if (lost.voice)
    return `音色「${lost.voice}」所属的 Key「${label}」${reason}，请在节点上改用其他音色，或重新复刻后再运行。`
  return lost.reason === 'missing'
    ? `原来的 Key「${label}」已删除，无法取回之前的结果。为避免重复计费没有自动重新提交。`
    : `原来的 Key「${label}」已被替换，暂时无法取回结果。把这组 Key 改回原来的内容后可重新获取；不需要原结果的话，可以用当前 Key 重新提交（会再次计费）。`
}

export function credentialConfirmation(recovery: JobRecovery): string | undefined {
  const lost = recovery.credentialLost
  if (!lost || lost.voice) return undefined
  const label = recovery.credentialLabel ?? '原组'
  const current = recovery.currentCredentialLabel ?? '默认'
  const uncertain = recovery.state === 'submit_unknown' ? '平台若其实已受理，会再生成一次。' : ''
  return lost.reason === 'missing'
    ? `原来的 Key「${label}」已删除，无法取回之前的结果。用当前 Key「${current}」重新提交会再次计费。${uncertain}确定吗？`
    : `原来的 Key「${label}」已被替换，暂时无法取回结果。把这组 Key 改回原来的内容后可重新获取；不需要原结果的话，用当前 Key「${current}」重新提交会再次计费。${uncertain}确定吗？`
}

/** 任务记录本身决定的恢复操作；节点是否还在、是否最新一次等界面条件由调用处再判断 */
export function recoveryActions(recovery: JobInfo['recovery']) {
  const state = recovery?.state
  return {
    // 已受理的任务先恢复原结果，输入变化先审查；只有明确失败才直接重试。
    retry: !recovery || state === 'remote_failed',
    refetch: !!recovery?.refetchable,
    attach: state === 'submit_unknown' && !!recovery?.attachable,
    resubmit:
      !recovery?.credentialLost?.voice &&
      (state === 'submit_unknown' || !!recovery?.credentialLost),
    dismiss:
      state === 'submit_unknown' ||
      !!recovery?.credentialLost ||
      ((state === 'fetch_failed' || state === 'remote_pending') && !recovery?.refetchable),
    review: state === 'review',
  }
}

export function describeRecovery(job: JobInfo): RecoveryView | null {
  const r = job.recovery
  if (!r || r.dismissed) return null
  const platform = r.provider ?? '平台'
  const id = r.remoteId ? `任务 ID ${r.remoteId}` : undefined
  const credentialDetail = credentialNote(r)
  switch (r.state) {
    case 'submit_unknown':
      return {
        title: '平台暂时没回结果',
        detail: [
          r.verifiable || r.refetchable
            ? '可能已经在生成。先再查一次，避免重复扣费'
            : `没法自动确认${platform}是否已经受理。重新提交可能重复扣费，请在「高级选项」里处理`,
          credentialDetail,
        ]
          .filter(Boolean)
          .join(' · '),
        tone: 'warning',
      }
    case 'fetch_failed':
      return {
        title: '平台已生成，结果没存到本地',
        detail: [credentialDetail ?? (r.refetchable ? '可以重新获取，不会重新提交' : r.note), id]
          .filter(Boolean)
          .join(' · '),
        tone: 'warning',
      }
    case 'remote_pending':
      return job.status === 'canceled'
        ? {
            title: '平台上的任务可能仍在生成',
            detail: [
              credentialDetail ??
                (r.refetchable ? '取消前平台已受理，费用按平台规则计算；可以去取回结果' : r.note),
              id,
            ]
              .filter(Boolean)
              .join(' · '),
            tone: 'muted',
          }
        : job.status === 'failed' || job.status === 'succeeded'
          ? {
              title: '平台已受理，结果尚未取回',
              detail: [
                credentialDetail ?? (r.refetchable ? '可以重新获取，不会重新提交' : r.note),
                id,
              ]
                .filter(Boolean)
                .join(' · '),
              tone: 'warning',
            }
          : null
    case 'stored':
      return {
        title: '结果已入库，待采用',
        detail: r.held ? HELD[r.held] : undefined,
        tone: 'muted',
      }
    case 'review':
      return { title: '输入已变，需要重新审查', detail: '没有提交，不会产生费用', tone: 'warning' }
    case 'remote_failed':
    case 'adopted':
      return null
  }
}

export const BATCH_OUTCOME: Record<BatchItem['outcome'], string> = {
  pending: '等待',
  running: '运行中',
  succeeded: '已生成',
  cached: '沿用',
  failed: '失败',
  canceled: '已取消',
  skipped: '跳过',
  review: '需重新审查',
}

export const BATCH_STAGE: Record<BatchItem['stage'], string> = {
  run: '生成',
  reuse: '沿用',
  blocked: '有阻断',
}
