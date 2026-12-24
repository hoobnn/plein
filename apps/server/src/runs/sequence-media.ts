import { stableStringify } from '@plein/canonical'
import { shotSegmentMapping } from '@plein/capabilities'
import {
  currentResult,
  inputEdges,
  isSequenceInstance,
  type PleinDoc,
  videoSegmentConflict,
} from '@plein/doc'
import { corePlugin, SEQUENCE_TYPE, sequenceNode } from '@plein/nodes'
import type { AssetRef, MediaInfo } from '@plein/plugin-sdk'
import type { StoryboardAudioSource } from '@plein/protocol'
import { withMediaAbort } from '../assets/media'
import type { PluginHost } from '../plugins/host'
import { NodeRunError } from '../plugins/provider-protocol'
import type { JobExpect } from './batch'

type SequenceScope = NonNullable<JobExpect['sequenceScope']>

function scopeSnapshot(doc: PleinDoc, scope: SequenceScope) {
  const maps = scope.shotIds.map((shotId) => shotSegmentMapping(doc, { ...scope, shotId }))
  if (maps.some((map) => map.problem || map.sequenceId !== scope.sequenceId)) return undefined
  const ids = [...new Set(maps.flatMap((map) => map.instances.map((row) => row.clipInstanceId)))]
  if (stableStringify(ids.sort()) !== stableStringify([...scope.clipInstanceIds].sort()))
    return undefined
  return stableStringify(maps.map(({ instances, users }) => ({ instances, users })))
}

function dialogueBindings(doc: PleinDoc, sequenceId: string, sources: ReadonlySet<string>) {
  const edges = inputEdges(doc, sequenceId, 'dialogue')
  return [...sources].map((source) => {
    const connections = edges.filter((edge) => edge.from[0] === source)
    const connection = connections.length === 1 ? connections[0] : undefined
    if (!connection) return { source }
    const port = connection.from[1]
    const node = doc.get(source)
    const result = node?.kind === 'node' ? currentResult(node, port) : undefined
    const assetId =
      node?.kind === 'audio'
        ? node.assetId
        : result?.value.type === 'audio'
          ? result.value.assetId
          : undefined
    const ref: StoryboardAudioSource | undefined = assetId
      ? { source, port, assetId, ...(result ? { resultId: result.id, runId: result.runId } : {}) }
      : undefined
    return { source, edgeId: connection.id, port, ref }
  })
}

function fixedClips(doc: PleinDoc, sequenceId: string, ids?: ReadonlySet<string>) {
  const sequence = doc.get(sequenceId)
  if (sequence?.nodeType !== SEQUENCE_TYPE || sequence.params?.instanceVersion !== 2)
    return undefined
  const parsed = sequenceNode.params.safeParse(sequence.params)
  if (!parsed.success || !parsed.data.clips.every(isSequenceInstance))
    throw new NodeRunError('invalid_input', '序列实例损坏，请先修复')
  return parsed.data.clips.flatMap((row) =>
    row.segment && (!ids || ids.has(row.clipInstanceId!)) ? [{ ...row, segment: row.segment }] : [],
  )
}

/** 一轮预检、提交或采用前复查共用同一用户与取消信号，下一轮重新读取原件。 */
export class SequenceMediaChecks {
  private readonly reads = new Map<string, Promise<{ kind: AssetRef['kind']; info: MediaInfo }>>()

  constructor(
    private readonly host: Pick<PluginHost, 'verifyAsset' | 'services'>,
    private readonly ownerId: string,
    private readonly signal: AbortSignal,
  ) {}

  private read(ref: AssetRef) {
    this.signal.throwIfAborted()
    let pending = this.reads.get(ref.assetId)
    if (!pending) {
      pending = this.probe(ref)
      this.reads.set(ref.assetId, pending)
    }
    return pending
  }

  private async probe(ref: AssetRef) {
    const asset = await this.host.verifyAsset(this.ownerId, ref.assetId)
    const services = this.host.services(corePlugin.manifest, {
      ownerId: this.ownerId,
      signal: this.signal,
    })
    const info = await withMediaAbort(this.signal, () => services.media.probe(ref))
    this.signal.throwIfAborted()
    return { kind: asset.kind, info }
  }

  private async verifyAudioBindings(
    bindings: ReturnType<typeof dialogueBindings>,
    allowPending?: ReadonlySet<string>,
  ): Promise<StoryboardAudioSource[]> {
    const refs: StoryboardAudioSource[] = []
    for (const { source, port, ref } of bindings) {
      if (port === undefined)
        throw new NodeRunError('invalid_input', `配音 ${source} 的端口未明确连接或有歧义`)
      if (!ref) {
        if (allowPending?.has(source)) continue
        throw new NodeRunError('invalid_input', `配音 ${source} 尚无所选端口的音频素材`)
      }
      const { kind, info } = await this.read({ assetId: ref.assetId, kind: 'audio' })
      if (kind !== 'audio' || !info.hasAudio || !info.duration || !Number.isFinite(info.duration))
        throw new NodeRunError('invalid_input', `配音 ${source} 不是有效音轨`)
      refs.push(ref)
    }
    return refs
  }

  async verifyDialogue(
    doc: PleinDoc,
    sequenceId: string,
    sources: ReadonlySet<string>,
    allowPending?: ReadonlySet<string>,
  ) {
    const bindings = dialogueBindings(doc, sequenceId, sources)
    const refs = await this.verifyAudioBindings(bindings, allowPending)
    this.signal.throwIfAborted()
    // 后面的原件也可能读很久，所有来源（含待生成的端口）须在同一时刻复核。
    if (stableStringify(bindings) !== stableStringify(dialogueBindings(doc, sequenceId, sources)))
      throw new NodeRunError('invalid_input', '配音读取期间来源已变化，请重新检查')
    return refs
  }

  /** 每个原件只探测一次，同一文件的各段仍逐一核对入出点。 */
  async verifyFixedClips(doc: PleinDoc, sequenceId: string, clipInstanceIds?: ReadonlySet<string>) {
    const rows = fixedClips(doc, sequenceId, clipInstanceIds)
    if (!rows) return []
    const files = new Map<string, MediaInfo>()
    for (const row of rows) {
      if (row.sound === 'legacy')
        throw new NodeRunError('invalid_input', '固定段必须明确选择原生声、配音或混合路线')
      if (videoSegmentConflict(doc.elements(), row.segment))
        throw new NodeRunError('invalid_input', '同一固定段存在文件或出处冲突')
      const ref = row.segment.asset
      if (!files.has(ref.assetId)) {
        const { kind, info } = await this.read(ref)
        if (kind !== 'video') throw new NodeRunError('invalid_input', '固定段不是视频文件')
        if (!info.hasVideo || !info.duration || !Number.isFinite(info.duration))
          throw new NodeRunError('invalid_input', '固定段缺少有效视频时长')
        // 自带声音的视频音轨常比画面长几十毫秒，合成时会裁掉；差得多才是文件有问题
        if (
          !info.videoDuration ||
          !Number.isFinite(info.videoDuration) ||
          Math.abs(info.duration - info.videoDuration) > 0.5
        )
          throw new NodeRunError(
            'invalid_input',
            '固定段容器时长不能证明视频覆盖，请先拆分或重核实际视频时长',
          )
        files.set(ref.assetId, info)
      }
      const duration = files.get(ref.assetId)!.videoDuration!
      if (
        Math.abs(row.segment.duration - duration) > 1 / 30 + 0.001 ||
        row.in >= duration ||
        (row.out !== undefined && (row.out <= row.in || row.out > duration + 0.001))
      )
        throw new NodeRunError(
          'invalid_input',
          `剪辑实例 ${row.clipInstanceId} 的固定时长或源区间无效`,
        )
    }
    this.signal.throwIfAborted()
    if (files.size) {
      const latest = fixedClips(doc, sequenceId, clipInstanceIds)
      if (stableStringify(rows) !== stableStringify(latest))
        throw new NodeRunError('invalid_input', '素材读取期间固定段已变化，请重新检查')
      if (rows.some((row) => videoSegmentConflict(doc.elements(), row.segment)))
        throw new NodeRunError('invalid_input', '同一固定段存在文件或出处冲突')
    }
    return [...files].map(([assetId, info]) => ({ assetId, ...info }))
  }

  async scopeProblem(doc: PleinDoc, canvasId: string, scope: SequenceScope) {
    const snapshot = scope.canvasId === canvasId ? scopeSnapshot(doc, scope) : undefined
    if (snapshot === undefined) return '批准的序列映射范围已变化，请重新检查'
    const approved = scope.audioSources ?? []
    const sources = new Set(approved.map((ref) => ref.source))
    const audio = sources.size ? dialogueBindings(doc, scope.sequenceId, sources) : []
    let refs: StoryboardAudioSource[] = []
    try {
      await this.verifyFixedClips(doc, scope.sequenceId, new Set(scope.clipInstanceIds))
      if (audio.length) refs = await this.verifyAudioBindings(audio)
    } catch (error) {
      if (this.signal.aborted) throw error
      if (scopeSnapshot(doc, scope) !== snapshot) return '素材读取期间序列映射已变化'
      return `批准的固定文件已变化或不可读：${(error as Error).message}`
    }
    this.signal.throwIfAborted()
    if (scopeSnapshot(doc, scope) !== snapshot) return '素材读取期间序列映射已变化'
    if (audio.length) {
      const current = dialogueBindings(doc, scope.sequenceId, sources)
      if (
        stableStringify(audio) !== stableStringify(current) ||
        stableStringify(refs) !== stableStringify(approved)
      )
        return '批准的精确配音候选已变化'
    }
    return undefined
  }
}
