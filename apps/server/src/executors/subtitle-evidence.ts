import { type ComposeSpec, ProviderError, type SubtitlePlanEvidence } from '@plein/plugin-sdk'
import { mediaCaps, missingCapability } from '../assets/media'

/** 仅随工程交付的字幕不出现在视频中，也不需要本机烧录能力。 */
function burnPlan(spec: ComposeSpec) {
  const subtitles = spec.subtitles
  return subtitles?.cues.length && subtitles.render !== 'none' ? subtitles : undefined
}

export async function ensureSubtitleSupport(spec: ComposeSpec) {
  const plan = burnPlan(spec)
  if (!plan || plan.render === 'animated') return
  const caps = await mediaCaps()
  // ffmpeg 本身不可用时由宿主报告缺少工具，不误报为缺少滤镜。
  if (caps.ffmpeg && !caps.subtitles)
    throw new ProviderError('unavailable', missingCapability('subtitles'), { retryable: false })
}

/** Copy before compose awaits: this is the exact used spec, never a reconstruction from a live doc. */
export function freezeSubtitleEvidence(spec: ComposeSpec): SubtitlePlanEvidence | undefined {
  const cues = burnPlan(spec)?.cues ?? []
  if (cues.length > 5000) return undefined
  const evidence: SubtitlePlanEvidence = {
    version: 1,
    basis: 'executed-sequence-spec',
    enabled: cues.length > 0,
    // 证据必须与实际烧录的字幕逐条一致，连同句子 id、来源与时间来源一起留档
    cues: cues.map((cue) => ({
      start: cue.start,
      end: cue.end,
      text: cue.text,
      ...(cue.id !== undefined ? { id: cue.id } : {}),
      ...(cue.source !== undefined ? { source: cue.source } : {}),
      ...(cue.origin !== undefined ? { origin: cue.origin } : {}),
    })),
  }
  return Buffer.byteLength(JSON.stringify(evidence), 'utf8') <= 128 * 1024 ? evidence : undefined
}
