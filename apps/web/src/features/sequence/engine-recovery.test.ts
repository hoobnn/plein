import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { arrangeSequence, sequenceNode, sequenceTimeline } from '@plein/nodes'
import { previewScene } from './scene'
import { PreviewEngine, type Scene } from './engine'
import { Playhead } from './playhead'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}
const engines: PreviewEngine[] = []
const sources: Array<{
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}> = []
const decode = vi.fn()
const close = vi.fn(async () => {})
const requests = vi.fn<typeof fetch>()
const gain = () => ({
  gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
  connect: vi.fn(),
  disconnect: vi.fn(),
})
beforeEach(() => {
  sources.length = 0
  decode.mockReset().mockResolvedValue({ duration: 10, numberOfChannels: 2, length: 480000 })
  requests.mockReset().mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])))
  close.mockClear()
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  )
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('fetch', requests)
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running'
      currentTime = 0
      destination = {}
      createGain = gain
      decodeAudioData = decode
      close = close
      addEventListener() {}
      removeEventListener() {}
      createBufferSource() {
        const source = {
          start: vi.fn(),
          stop: vi.fn(),
          disconnect: vi.fn(),
          playbackRate: { value: 1 },
          connect: vi.fn(() => gain()),
          addEventListener: vi.fn(),
        }
        sources.push(source)
        return source
      }
    },
  )
})
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose()
  vi.unstubAllGlobals()
})
const scene: Scene = {
  width: 96,
  height: 64,
  total: 10,
  clips: [],
  sounds: [{ assetId: 'voice', start: 0, offset: 0, duration: 10, gain: 1 }],
}
function setup() {
  const playhead = new Playhead()
  playhead.setTotal(10)
  const issues = vi.fn()
  const engine = new PreviewEngine(playhead, issues)
  engines.push(engine)
  engine.setScene(scene)
  playhead.play()
  return { engine, playhead, issues }
}
const settle = async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('配音读取与预览释放', () => {
  it.each(['http', 'decode'] as const)(
    '%s 失败暂停并提示，只重试失败来源后可恢复声音',
    async (mode) => {
      if (mode === 'http') requests.mockResolvedValueOnce(new Response(null, { status: 503 }))
      else decode.mockRejectedValueOnce(new Error('invalid audio'))
      const { engine, playhead, issues } = setup()
      await vi.waitFor(() => expect(issues).toHaveBeenLastCalledWith(1))
      expect(playhead.playing).toBe(false)
      expect(sources).toHaveLength(0)
      engine.retryFailed()
      await vi.waitFor(() => expect(issues).toHaveBeenLastCalledWith(0))
      await settle()
      playhead.play()
      await vi.waitFor(() => expect(sources).toHaveLength(1))
      expect(sources[0]!.start).toHaveBeenCalledOnce()
      expect(requests).toHaveBeenCalledTimes(2)
    },
  )
  it('关闭时立即停止已有声音并释放音频上下文', async () => {
    const { engine } = setup()
    await vi.waitFor(() => expect(sources).toHaveLength(1))
    engine.dispose()
    expect(sources[0]!.stop).toHaveBeenLastCalledWith()
    expect(sources[0]!.disconnect).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })
  it('关闭时取消未完成读取，迟到响应不继续解码或播放', async () => {
    const held = deferred<Response>()
    requests.mockReturnValueOnce(held.promise)
    const { engine, issues } = setup()
    const signal = requests.mock.calls[0]![1]!.signal!
    engine.dispose()
    expect(signal.aborted).toBe(true)
    held.resolve(new Response(new Uint8Array([1])))
    await settle()
    expect(decode).not.toHaveBeenCalled()
    expect(sources).toHaveLength(0)
    expect(issues).not.toHaveBeenCalled()
  })
  it('解码中关闭，迟到成功不再排程旧声音', async () => {
    const held = deferred<AudioBuffer>()
    decode.mockReturnValueOnce(held.promise)
    const { engine } = setup()
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce())
    engine.dispose()
    held.resolve({ duration: 10, numberOfChannels: 2, length: 480000 } as AudioBuffer)
    await settle()
    expect(sources).toHaveLength(0)
  })
  it('移出后重新加入同一配音，旧失败不能暂停新的播放或污染错误状态', async () => {
    const held = deferred<Response>()
    requests.mockReturnValueOnce(held.promise)
    const { engine, playhead, issues } = setup()
    const oldSignal = requests.mock.calls[0]![1]!.signal!
    engine.setScene({ ...scene, sounds: [] })
    expect(oldSignal.aborted).toBe(true)
    engine.setScene(scene)
    await vi.waitFor(() => expect(sources).toHaveLength(1))
    held.reject(new Error('old failed'))
    await settle()
    expect(playhead.playing).toBe(true)
    expect(issues).not.toHaveBeenCalled()
    expect(requests).toHaveBeenCalledTimes(2)
  })
  it('暂停后迟到解码不播放，再播放复用成功缓冲', async () => {
    const held = deferred<AudioBuffer>()
    decode.mockReturnValueOnce(held.promise)
    const { playhead } = setup()
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce())
    playhead.pause()
    held.resolve({ duration: 10, numberOfChannels: 2, length: 480000 } as AudioBuffer)
    await settle()
    expect(sources).toHaveLength(0)
    playhead.play()
    await vi.waitFor(() => expect(sources).toHaveLength(1))
    expect(requests).toHaveBeenCalledOnce()
  })
})

function videoScene(count: number, clipVolume = 1) {
  const params = sequenceNode.params.parse({ clipVolume })
  const rows = arrangeSequence(params, {
    clips: Array.from({ length: count }, (_, index) => ({
      type: 'video',
      kind: 'video',
      source: `source-${index}`,
      assetId: `clip-${index}`,
    })),
  })
  const timeline = sequenceTimeline(params, rows, { clips: rows.map(() => 4), dialogue: [] })
  return previewScene(rows, timeline, params)
}

function play(input: Scene, start = 0) {
  let tick!: () => void
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    tick = callback
    return 1
  })
  const playhead = new Playhead()
  playhead.setTotal(input.total)
  const issues = vi.fn()
  const engine = new PreviewEngine(playhead, issues)
  engines.push(engine)
  engine.setScene(input)
  let now = 0
  playhead.setClock({ now: () => now })
  playhead.seek(start)
  playhead.play()
  return {
    playhead,
    issues,
    advance(seconds: number) {
      now += seconds
      tick()
    },
  }
}

describe('预览声音滚动加载', () => {
  it('120 段从片尾起播，只解码最后一段的音频衍生物，暂停再播放可复用', async () => {
    const { playhead } = play(videoScene(120), 478)
    await settle()
    expect(requests.mock.calls.map(([path]) => path)).toEqual([
      '/api/assets/clip-119/audio-preview',
    ])
    expect(decode).toHaveBeenCalledOnce()
    expect(sources).toHaveLength(1)
    expect(sources[0]!.start).toHaveBeenCalledWith(0, 2)
    playhead.pause()
    playhead.play()
    await settle()
    expect(sources).toHaveLength(2)
    expect(requests).toHaveBeenCalledOnce()
  })

  it('原声静音无需预取；正常播放只给新进入窗口的声音排程一次', async () => {
    const muted = play(videoScene(120, 0), 478)
    await settle()
    expect(requests).not.toHaveBeenCalled()
    muted.playhead.pause()
    const { advance } = play(videoScene(120))
    await settle()
    expect(requests).toHaveBeenCalledTimes(2)
    advance(3.9)
    await settle()
    expect(requests).toHaveBeenCalledTimes(2)
    advance(0.2)
    await settle()
    expect(requests).toHaveBeenCalledTimes(3)
    expect(sources).toHaveLength(3)
    expect(sources[0]!.start).toHaveBeenCalledOnce()
  })

  it('限制并发，跳转撤销旧窗口的在途和排队请求，晚回结果不解码', async () => {
    const blocked: Array<ReturnType<typeof deferred<Response>>> = []
    requests.mockImplementation(async () => {
      const held = deferred<Response>()
      blocked.push(held)
      return held.promise
    })
    const input = {
      ...scene,
      total: 40,
      sounds: Array.from({ length: 21 }, (_, i) => ({
        ...scene.sounds[0]!,
        assetId: `voice-${i}`,
        start: i === 20 ? 30 : 0,
      })),
    }
    const { playhead, issues } = play(input)
    expect(blocked).toHaveLength(3)
    playhead.seek(31)
    expect(requests.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true)
    for (const request of blocked) request.resolve(new Response(new Uint8Array([1])))
    await settle()
    expect(decode).not.toHaveBeenCalled()
    expect(blocked).toHaveLength(4)
    expect(requests.mock.calls.at(-1)?.[0]).toBe('/api/assets/voice-20')
    blocked.at(-1)!.resolve(new Response(new Uint8Array([1])))
    await settle()
    expect(decode).toHaveBeenCalledOnce()
    expect(sources).toHaveLength(1)
    expect(issues).not.toHaveBeenCalled()
  })

  it('跳转后旧解码不占缓存，队列直到真实解码完成才复用并发名额', async () => {
    const held = deferred<AudioBuffer>()
    decode.mockReturnValue(held.promise)
    const { playhead } = play({
      ...scene,
      total: 40,
      sounds: Array.from({ length: 8 }, (_, i) => ({
        ...scene.sounds[0]!,
        assetId: `voice-${i}`,
        start: i < 4 ? 0 : 30,
      })),
    })
    await settle()
    expect(decode).toHaveBeenCalledTimes(3)
    playhead.seek(31)
    await settle()
    expect(decode).toHaveBeenCalledTimes(3)
    held.resolve({ duration: 10, numberOfChannels: 2, length: 480000 } as AudioBuffer)
    await settle()
    expect(sources).toHaveLength(4)
    expect(decode).toHaveBeenCalledTimes(7)
    playhead.seek(1)
    await settle()
    expect(decode).toHaveBeenCalledTimes(11)
  })

  it('同一素材在窗口内重复使用，只解码一次，分别从自己的入点播放', async () => {
    play({
      ...scene,
      sounds: [
        { ...scene.sounds[0]!, duration: 2 },
        { ...scene.sounds[0]!, start: 2, offset: 3, duration: 2 },
      ],
    })
    await settle()
    expect(requests).toHaveBeenCalledOnce()
    expect(decode).toHaveBeenCalledOnce()
    expect(sources.map((source) => source.start.mock.calls[0])).toEqual([
      [0, 0],
      [2, 3],
    ])
  })

  it('缓存按解码字节数淘汰，单个超限的音频仍可播放', async () => {
    decode.mockResolvedValue({ duration: 100, numberOfChannels: 2, length: 4800000 })
    const { playhead } = play({
      ...scene,
      total: 30,
      sounds: [0, 10, 20].map((start) => ({
        ...scene.sounds[0]!,
        start,
        assetId: `voice-${start}`,
      })),
    })
    await settle()
    playhead.seek(11)
    await settle()
    playhead.seek(12)
    await settle()
    expect(decode).toHaveBeenCalledTimes(2)
    playhead.seek(1)
    await settle()
    expect(decode).toHaveBeenCalledTimes(3)
    decode.mockResolvedValue({ duration: 200, numberOfChannels: 2, length: 9600000 })
    playhead.seek(21)
    await settle()
    playhead.seek(22)
    await settle()
    expect(decode).toHaveBeenCalledTimes(5)
    expect(sources).toHaveLength(6)
  })

  it('明确无声时不下载原片', async () => {
    requests.mockResolvedValue(new Response(null, { status: 204 }))
    const { issues, playhead } = play(videoScene(1))
    await settle()
    expect(requests).toHaveBeenCalledOnce()
    expect(decode).not.toHaveBeenCalled()
    expect(playhead.playing).toBe(true)
    expect(issues).not.toHaveBeenCalled()
  })

  it.each(['unavailable', 'codec'])('音频衍生物 %s 时退回当前视频原件', async (mode) => {
    if (mode === 'unavailable') requests.mockResolvedValueOnce(new Response(null, { status: 404 }))
    else decode.mockRejectedValueOnce(new Error('codec not supported'))
    const { issues } = play(videoScene(1))
    await settle()
    expect(requests.mock.calls.map(([path]) => path)).toEqual([
      '/api/assets/clip-0/audio-preview',
      '/api/assets/clip-0',
    ])
    expect(sources).toHaveLength(1)
    expect(issues).not.toHaveBeenCalled()
  })
})
