import { assetUrls } from '../../api/client'

const MAX_LOADS = 3
const MAX_BYTES = 64 * 1024 * 1024
const MAX_ENTRIES = 128

interface Load {
  video: boolean
  request: AbortController
  started: boolean
  promise: Promise<AudioBuffer | null>
  resolve(value: AudioBuffer | null): void
}

/** 控制一次预览的读取和解码并发，缓存按实际 PCM 字节数淘汰。 */
export class PreviewAudioBuffers {
  private pending = new Map<string, Load>()
  private active = 0
  private cache = new Map<string, { buffer: AudioBuffer | null; bytes: number }>()
  private bytes = 0

  constructor(
    private context: AudioContext,
    private report: (assetId: string, failed: boolean) => void,
  ) {}

  read(assetId: string, video: boolean) {
    const hit = this.cache.get(assetId)
    if (hit) {
      this.cache.delete(assetId)
      this.cache.set(assetId, hit)
      return Promise.resolve(hit.buffer)
    }
    const current = this.pending.get(assetId)
    if (current) return current.promise
    let resolve!: Load['resolve']
    const promise = new Promise<AudioBuffer | null>((done) => {
      resolve = done
    })
    this.pending.set(assetId, {
      video,
      request: new AbortController(),
      started: false,
      promise,
      resolve,
    })
    this.pump()
    return promise
  }

  /** 跳转时撤销不再需要的读取；素材移出场景时也释放已经成功的解码。 */
  retain(keep: ReadonlySet<string>, dropCached = false) {
    for (const [id, load] of this.pending) {
      if (keep.has(id)) continue
      this.pending.delete(id)
      load.request.abort()
      load.resolve(null)
    }
    if (dropCached) for (const id of this.cache.keys()) if (!keep.has(id)) this.forget(id)
  }

  private forget(id: string) {
    this.bytes -= this.cache.get(id)?.bytes ?? 0
    this.cache.delete(id)
  }

  private remember(id: string, buffer: AudioBuffer | null) {
    const bytes = buffer
      ? buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT
      : 0
    // 超大声音交给本次播放使用，结束后不再常驻；无声视频也受条目数限制。
    if (bytes > MAX_BYTES) return
    this.bytes += bytes
    this.cache.set(id, { buffer, bytes })
    while (this.bytes > MAX_BYTES || this.cache.size > MAX_ENTRIES)
      this.forget(this.cache.keys().next().value!)
  }

  private pump() {
    for (const [id, load] of this.pending) {
      if (this.active >= MAX_LOADS) break
      if (load.started) continue
      load.started = true
      this.active++
      void this.load(id, load)
    }
  }

  private async load(id: string, load: Load) {
    const signal = load.request.signal
    let buffer: AudioBuffer | null = null
    let failed = false
    try {
      buffer = await this.decode(id, load.video, signal)
    } catch {
      failed = true
    } finally {
      // decodeAudioData 不能取消。旧任务直到解码结束才归还并发名额，结果不再写回。
      this.active--
      if (this.pending.get(id) === load) {
        this.pending.delete(id)
        if (!failed) this.remember(id, buffer)
        load.resolve(buffer)
        this.report(id, failed)
      }
      this.pump()
    }
  }

  private async decode(id: string, video: boolean, signal: AbortSignal) {
    const bytes = async (response: Response) => {
      if (!response.ok) throw new Error(String(response.status))
      const data = await response.arrayBuffer()
      signal.throwIfAborted()
      return data
    }
    if (video) {
      try {
        const response = await fetch(assetUrls.variant(id, 'audio-preview'), { signal })
        if (response.status === 204) return null
        return await this.context.decodeAudioData(await bytes(response))
      } catch {
        // 旧服务、没有转码能力或浏览器不支持衍生格式时，仍可解码原视频。
        signal.throwIfAborted()
      }
    }
    const data = await bytes(await fetch(assetUrls.original(id), { signal }))
    try {
      return await this.context.decodeAudioData(data)
    } catch (error) {
      // 旧服务无法区分无声视频。独立音频的失败仍须提示用户。
      if (video) return null
      throw error
    }
  }
}
