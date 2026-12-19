import { SequenceExportRequest } from '@plein/protocol'
import { createReadStream } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import {
  type AssetRef,
  CompositionSourceRef,
  type ComposeSpec,
  type ExecutorContext,
  type MediaInfo,
  type PluginManifest,
  ProviderError,
} from '@plein/plugin-sdk'
import { composeVideo, compositionDuration, validateComposeOverlays } from '../assets/compose'
import { analyzeVideo } from '../assets/shot-analysis'
import { checkVideo } from '../assets/delivery-check'
import {
  DELIVERY_CHECK_LIMITS,
  SHOT_ANALYSIS_LIMITS,
  MotionParams,
  CaptionLayerParams,
} from '@plein/nodes'
import { hasFfmpeg, probeMedia, mediaToolPaths, withMediaAbort } from '../assets/media'
import { renderMotion } from '../motion/render'
import { renderCaptionLayer } from '../motion/captions'
import { motionChromePath } from '../motion/identity'
import type { AssetStore } from '../assets/store'
import { PermissionError } from './sandbox'

/** 插件只接触绑定了当前清单、账户和取消信号的媒体能力。 */
export class PluginMedia {
  constructor(private readonly assets: AssetStore) {}

  services(
    manifest: PluginManifest,
    ownerId: string,
    signal: AbortSignal,
    onProgress?: (fraction: number) => void,
  ): Pick<ExecutorContext, 'assets' | 'media'> {
    return {
      assets: {
        put: async (file) => {
          if (manifest.permissions.assets !== 'write')
            throw new PermissionError(`插件 ${manifest.id} 没有写资产的权限`)
          const a = await this.assets.ingest(ownerId, Readable.from([Buffer.from(file.data)]), {
            mime: file.mime,
            name: file.name ?? 'file',
          })
          return { assetId: a.id, kind: a.kind, mime: a.mime }
        },
        read: (ref) => this.readAsset(manifest, ownerId, ref),
      },
      media: {
        renderComposition: (spec) =>
          this.renderComposition(manifest, ownerId, spec, signal, onProgress),
        probe: (ref) => this.probe(manifest, ownerId, ref),
        checkVideo: async (ref, request) => {
          const localSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(DELIVERY_CHECK_LIMITS.timeoutMs),
          ])
          return withMediaAbort(localSignal, async () => {
            await this.mediaPath(manifest, ownerId, ref)
            return this.assets.activity.run(() =>
              checkVideo(this.assets, ownerId, ref, request, localSignal, (fraction) =>
                onProgress?.(fraction),
              ),
            )
          })
        },
        analyzeVideo: async (ref, options) => {
          const localSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(SHOT_ANALYSIS_LIMITS.timeoutMs),
          ])
          return withMediaAbort(localSignal, async () => {
            await this.mediaPath(manifest, ownerId, ref)
            if (manifest.permissions.assets !== 'write')
              throw new PermissionError(`插件 ${manifest.id} 没有写资产的权限`)
            return this.assets.activity.run(() =>
              analyzeVideo(this.assets, ownerId, ref, options, localSignal, (fraction) =>
                onProgress?.(fraction),
              ),
            )
          })
        },
        compose: (spec) =>
          this.compose(manifest, ownerId, spec, signal, (f) =>
            onProgress?.(Math.min(1, Math.max(0, f))),
          ),
      },
    }
  }

  private async renderComposition(
    manifest: PluginManifest,
    ownerId: string,
    spec: { params: Record<string, unknown>; image?: AssetRef; video?: AssetRef },
    signal: AbortSignal,
    onProgress?: (fraction: number) => void,
  ): Promise<AssetRef> {
    if (
      manifest.id !== 'plein/core' ||
      !manifest.permissions.media ||
      manifest.permissions.assets !== 'write'
    )
      throw new PermissionError('只有内置动态合成可以启动本地渲染器')
    const parsed = MotionParams.safeParse(spec.params)
    if (!parsed.success)
      throw new ProviderError('invalid_input', '动态合成参数不合法', { retryable: false })
    const inputs: import('../motion/render').MotionInputs = {}
    for (const kind of ['image', 'video'] as const) {
      const ref = spec[kind]
      if (!ref) continue
      const asset = this.assets.get(ownerId, ref.assetId)
      if (!asset || asset.kind !== kind)
        throw new ProviderError(
          'invalid_input',
          `动态合成${kind === 'image' ? '图片' : '视频'}不存在`,
        )
      await this.assets.verifyOriginal(ownerId, asset.id)
      inputs[kind] = {
        assetId: asset.id,
        path: this.assets.originalPath(asset.id),
        mime: asset.mime,
      }
    }
    const dir = await this.assets.tempDir()
    try {
      const out = await renderMotion(parsed.data, inputs, dir, {
        ...mediaToolPaths(),
        signal,
        chromePath: motionChromePath(),
        progress: (event) => onProgress?.(event.percent / 100),
      })
      signal.throwIfAborted()
      const bundle = await this.assets.ingest(ownerId, Readable.from([out.sourceZip]), {
        mime: 'application/zip',
        name: '动态合成源工程.zip',
      })
      const sourceManifest = await this.assets.ingest(
        ownerId,
        Readable.from([Buffer.from(JSON.stringify(out.manifest))]),
        { mime: 'application/json', name: '动态合成来源.json' },
      )
      signal.throwIfAborted()
      const video = await this.assets.ingest(ownerId, createReadStream(out.outputPath), {
        mime: out.mime,
        name: `${parsed.data.title || '动态合成'}.${out.mime === 'video/webm' ? 'webm' : 'mp4'}`,
      })
      return {
        assetId: video.id,
        kind: video.kind,
        mime: video.mime,
        compositionSource: {
          version: 1,
          bundleAssetId: bundle.id,
          manifestAssetId: sourceManifest.id,
          dependencyAssetIds: out.manifest.dependencyAssetIds,
          rendererIdentity: out.identity,
        },
      }
    } catch (error) {
      if (signal.aborted) throw new ProviderError('cancelled', '已取消动态合成')
      if (error instanceof ProviderError) throw error
      throw new ProviderError('unavailable', (error as Error).message, { retryable: false })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // ── 内部 ──────────────────────────────────────────

  async readAsset(manifest: PluginManifest, ownerId: string, ref: AssetRef) {
    if (manifest.permissions.assets === 'none')
      throw new PermissionError(`插件 ${manifest.id} 没有读资产的权限`)
    const asset = this.assets.get(ownerId, ref.assetId)
    if (!asset) throw new ProviderError('invalid_input', `资产 ${ref.assetId} 不存在`)
    const path = this.assets.originalPath(asset.id)
    let videoInfo: Awaited<ReturnType<typeof probeMedia>> | undefined
    if (asset.kind === 'video') {
      try {
        videoInfo = await probeMedia(path)
      } catch {
        // 可选探测信息保持未知；需要这些信息的平台负责拒绝，避免改变其他平台的素材读取契约。
      }
    }
    return {
      ...(videoInfo
        ? {
            videoCodec: videoInfo.videoCodec,
            frameRate: videoInfo.frameRate,
            audioCodecs: videoInfo.audioCodecs,
          }
        : {}),
      data: new Uint8Array(await readFile(path)),
      mime: asset.mime,
      duration: asset.duration,
      width: asset.width,
      height: asset.height,
    }
  }

  /** 插件有 media 权限、ffmpeg 可用时，返回资产原文件路径 */
  private async mediaPath(manifest: PluginManifest, ownerId: string, ref: AssetRef) {
    if (!manifest.permissions.media)
      throw new PermissionError(`插件 ${manifest.id} 没有处理媒体的权限`)
    if (!(await hasFfmpeg()))
      throw new ProviderError('unavailable', '没有找到 ffmpeg，无法处理视频和音频', {
        retryable: false,
      })
    const asset = this.assets.get(ownerId, ref.assetId)
    if (!asset) throw new ProviderError('invalid_input', `资产 ${ref.assetId} 不存在`)
    return this.assets.originalPath(asset.id)
  }

  private async probe(
    manifest: PluginManifest,
    ownerId: string,
    ref: AssetRef,
  ): Promise<MediaInfo> {
    return probeMedia(await this.mediaPath(manifest, ownerId, ref))
  }

  private async compose(
    manifest: PluginManifest,
    ownerId: string,
    spec: ComposeSpec,
    signal: AbortSignal,
    onProgress: (fraction: number) => void,
  ): Promise<AssetRef> {
    const parsed = SequenceExportRequest.safeParse({ spec })
    if (!parsed.success)
      throw new ProviderError('invalid_input', '序列合成参数不合法', { retryable: false })
    spec = parsed.data.spec
    const clips = await Promise.all(
      spec.clips.map((c) => this.mediaPath(manifest, ownerId, c.asset)),
    )
    const audio = await Promise.all(
      spec.audio.map((a) => this.mediaPath(manifest, ownerId, a.asset)),
    )
    const overlays = await Promise.all(
      (spec.overlays ?? []).map(async (overlay) => {
        await this.assets.verifyOriginal(ownerId, overlay.asset.assetId)
        if (overlay.asset.compositionSource) {
          const source = CompositionSourceRef.parse(overlay.asset.compositionSource)
          for (const id of [
            source.bundleAssetId,
            source.manifestAssetId,
            ...source.dependencyAssetIds,
          ])
            await this.assets.verifyOriginal(ownerId, id)
        }
        return this.mediaPath(manifest, ownerId, overlay.asset)
      }),
    )
    const [infos, overlayInfos] = await Promise.all([
      Promise.all(clips.map((f) => probeMedia(f))),
      Promise.all(overlays.map((f) => probeMedia(f))),
    ])
    try {
      validateComposeOverlays(spec, overlayInfos, compositionDuration(spec, infos))
    } catch (error) {
      throw new ProviderError('invalid_input', (error as Error).message, { retryable: false })
    }
    if (
      spec.subtitles?.render === 'animated' &&
      spec.subtitles.cues.length &&
      manifest.id !== 'plein/core'
    )
      throw new PermissionError('只有内置序列可以启动动画字幕渲染器')
    const animated = spec.subtitles?.render === 'animated' && spec.subtitles.cues.length
    const captionInput = animated
      ? CaptionLayerParams.safeParse({
          width: spec.width,
          height: spec.height,
          fps: 30,
          duration: compositionDuration(spec, infos),
          cues: spec.subtitles!.cues,
          style: spec.subtitles!.style,
          animation: spec.subtitles!.animation ?? 'pop',
        })
      : undefined
    if (captionInput && !captionInput.success)
      throw new ProviderError(
        'invalid_input',
        compositionDuration(spec, infos) > 300
          ? '动画字幕目前支持最长 300 秒的序列，请缩短序列或使用普通字幕'
          : `动画字幕参数不合法：${captionInput.error.issues[0]?.message ?? '请检查字幕数量、文本与时间'}`,
        { retryable: false },
      )
    const missing = infos.findIndex((i) => !i.hasVideo)
    if (missing >= 0) throw new ProviderError('invalid_input', `第 ${missing + 1} 段不是视频`)
    const dir = await this.assets.tempDir()
    try {
      let renderedSpec = spec
      if (captionInput?.success) {
        const duration = compositionDuration(spec, infos)
        const caption = await renderCaptionLayer(captionInput.data, `${dir}/captions`, {
          ...mediaToolPaths(),
          chromePath: motionChromePath(),
          signal,
          progress: (event) => onProgress((event.percent / 100) * 0.65),
        })
        overlays.push(caption.outputPath)
        overlayInfos.push({
          hasVideo: true,
          hasAudio: false,
          duration,
          videoCodec: 'vp9',
          hasAlpha: true,
        })
        renderedSpec = {
          ...spec,
          overlays: [
            ...(spec.overlays ?? []),
            {
              id: 'plein-captions',
              asset: { assetId: 'internal-caption-layer', kind: 'video', mime: caption.mime },
              start: 0,
              duration,
              in: 0,
              speed: 1,
              x: 0,
              y: 0,
              width: 1,
              height: 1,
              opacity: 1,
            },
          ],
        }
      }
      const { file } = await composeVideo(
        renderedSpec,
        { clips, audio, overlays },
        { clips: infos, overlays: overlayInfos },
        dir,
        {
          signal,
          onProgress: (f) => onProgress(animated ? 0.65 + f * 0.35 : f),
          internalCaptionLayer: Boolean(animated),
        },
      )
      const a = await this.assets.ingest(ownerId, createReadStream(file), {
        mime: 'video/mp4',
        name: `${spec.name ?? '成片'}.mp4`,
      })
      return { assetId: a.id, kind: a.kind, mime: a.mime }
    } catch (err) {
      if (signal.aborted) throw new ProviderError('cancelled', '已取消')
      if (err instanceof ProviderError) throw err
      if (err && typeof err === 'object' && 'retryable' in err && err.retryable === false)
        throw new ProviderError('unavailable', err instanceof Error ? err.message : String(err), {
          retryable: false,
        })
      throw new ProviderError('unknown', (err as Error).message)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
