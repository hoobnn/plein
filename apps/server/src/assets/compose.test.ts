import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { DUCK_LEVEL, duckEnvelope } from '@plein/nodes'
import type { AssetRef, ComposeSpec } from '@plein/plugin-sdk'
import { describe, expect, it } from 'vite-plus/test'
import { tempDir } from '../testing'
import { composeVideo, envelopeExpr, validateComposeOverlays } from './compose'
import { ffmpegBin, h264Args, hasFfmpeg, mediaToolPaths, probeMedia } from './media'

const ffmpeg = await hasFfmpeg()
const ff = (...args: string[]) =>
  execFileSync(ffmpegBin(), ['-hide_banner', '-v', 'error', '-y', ...args], { encoding: 'utf8' })
const ref = <K extends 'video' | 'audio'>(assetId: string, kind: K): AssetRef & { kind: K } => ({
  assetId,
  kind,
})

const pixelAt = (file: string, time: number, x: number, y: number) => [
  ...execFileSync(ffmpegBin(), [
    '-v',
    'error',
    '-ss',
    String(time),
    '-i',
    file,
    '-vf',
    `crop=2:2:${x}:${y},scale=1:1`,
    '-frames:v',
    '1',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    'pipe:1',
  ]),
]

/** 逐帧解码，避免只检查容器时长时漏掉剪辑切点漂移。 */
function decodedColors(file: string) {
  const rgb = execFileSync(ffmpegBin(), [
    '-v',
    'error',
    '-i',
    file,
    '-vf',
    'scale=1:1',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    '-',
  ])
  return Array.from({ length: rgb.length / 3 }, (_, i) =>
    rgb[3 * i]! > rgb[3 * i + 2]! ? 'red' : 'blue',
  )
}

function decodedSamples(file: string) {
  const pcm = execFileSync(ffmpegBin(), [
    '-v',
    'error',
    '-i',
    file,
    '-vn',
    '-ac',
    '1',
    '-f',
    'f32le',
    '-',
  ])
  return new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4)
}

describe('envelopeExpr', () => {
  it.skipIf(!ffmpeg).each([25, 100])('%i 段分散对白的配乐压低与恢复可实际解析并渲染', (count) => {
    const env = duckEnvelope({
      total: count * 2,
      clips: Array.from({ length: count }, (_, i) => ({
        start: 2 * i,
        length: 2,
        cues: [],
        lines: [{ start: 2 * i, duration: 0.5 }],
      })),
    })
    const pcm = execFileSync(
      ffmpegBin(),
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `aevalsrc=0.5:s=8000:d=${count * 2}`,
        '-af',
        `asetnsamples=n=80:p=0,volume='${envelopeExpr(env, 0)}':eval=frame`,
        '-f',
        'f32le',
        '-',
      ],
      { maxBuffer: 8 * 1024 * 1024 },
    )
    for (const i of [0, Math.floor(count / 2), count - 1]) {
      const sample = (offset: number) => pcm.readFloatLE(Math.round((i * 2 + offset) * 8000) * 4)
      expect(sample(0.1)).toBeCloseTo(0.5 * DUCK_LEVEL, 3)
      expect(sample(0.7)).toBeCloseTo((0.5 * (DUCK_LEVEL + 1)) / 2, 3)
      expect(sample(1.3)).toBeCloseTo(0.5, 3)
    }
  })

  it('分段线性，两端保持端点值，时间按这条声音的起点平移', () => {
    const expr = envelopeExpr(
      [
        [1, 1],
        [2, 0.5],
      ],
      0.5,
    )
    expect(expr).toBe('if(lt(t,0.5),1,if(lt(t,1.5),1+(-0.5)*(t-0.5)/1,0.5))')
  })
})

describe.skipIf(!ffmpeg)('composeVideo', () => {
  it.each([
    [24, 0.3],
    [30, 0.3],
    [24, 0.25],
  ])(
    '%i fps 源硬切到 30 fps，每段 %s 秒，音频与画面按累计切点对齐到末镜头',
    async (fps, length) => {
      const dir = tempDir()
      const encoder = await h264Args()
      const colors = ['red', 'blue']
      const paths = colors.map((color, i) => {
        const path = join(dir, color + '.mp4')
        ff(
          '-f',
          'lavfi',
          '-i',
          `color=c=${color}:d=1:s=64x36:r=${fps}`,
          '-f',
          'lavfi',
          '-i',
          i ? 'anullsrc=d=1:r=48000' : 'sine=f=240:d=1:r=48000',
          ...encoder,
          '-c:a',
          'aac',
          path,
        )
        return path
      })
      const infos = await Promise.all(paths.map(probeMedia))
      const clips = Array.from({ length: 12 }, (_, i) => ({
        asset: ref(colors[i % 2]!, 'video'),
        in: 0,
        out: length,
        volume: 1,
      }))
      const { file } = await composeVideo(
        { width: 64, height: 36, fps: 30, clips, audio: [] },
        { clips: clips.map((_, i) => paths[i % 2]!), audio: [] },
        { clips: clips.map((_, i) => infos[i % 2]!) },
        dir,
        { signal: new AbortController().signal },
      )
      const frame = (i: number) => Math.round(i * length * 30)
      const frames = decodedColors(file)
      expect(frames).toHaveLength(frame(12))
      const starts = frames.flatMap((color, i) => (frames[i - 1] === color ? [] : [i]))
      expect(starts).toEqual(clips.map((_, i) => frame(i)))
      expect(frames.at(-1)).toBe('blue')
      const pcm = decodedSamples(file)
      for (let i = 0; i < 12; i++) {
        const start = 1600 * frame(i),
          end = 1600 * frame(i + 1)
        // AAC 窗口可能影响接缝两侧的少量样本。
        for (const offset of [start + 450, end - 900]) {
          const peak = pcm
            .subarray(offset, offset + 450)
            .reduce((max, v) => Math.max(max, Math.abs(v)), 0)
          expect(peak > 0.03).toBe(i % 2 === 0)
        }
      }
    },
    30_000,
  )
  it('全静音 AAC、零音量附加对白与正常有声均可响度标准化，输出为有限有效的样本', async () => {
    const dir = tempDir()
    const video = join(dir, 'base.mp4'),
      silent = join(dir, 'silent.mp4'),
      voice = join(dir, 'voice.wav')
    ff('-f', 'lavfi', '-i', 'color=c=blue:d=1.2:s=64x36:r=30', ...(await h264Args()), video)
    ff(
      '-i',
      video,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=d=1.2:r=48000:cl=stereo',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      silent,
    )
    ff('-f', 'lavfi', '-i', 'sine=f=440:d=1.2:r=48000', voice)
    for (const [source, volume] of [
      [video, undefined],
      [silent, undefined],
      [video, 0],
      [video, 1],
    ] as const) {
      const audio = volume === undefined ? [] : [{ asset: ref('voice', 'audio'), start: 0, volume }]
      const { file } = await composeVideo(
        {
          width: 64,
          height: 36,
          fps: 30,
          clips: [{ asset: ref('clip', 'video'), in: 0, volume: 1 }],
          audio,
          loudnorm: true,
        },
        { clips: [source], audio: audio.map(() => voice) },
        { clips: [await probeMedia(source)] },
        dir,
        { signal: new AbortController().signal },
      )
      const samples = decodedSamples(file)
      expect(samples.length).toBeGreaterThanOrEqual(1.2 * 48000)
      const peak = samples.reduce((max, v) => Math.max(max, Math.abs(v)), 0)
      expect(Number.isFinite(peak)).toBe(true)
      if (volume === 1) expect(peak).toBeGreaterThan(0.05)
      else expect(peak).toBeLessThan(0.0001)
    }
  }, 30_000)

  it('五分钟低帧率素材只取片尾，两倍速实际输出保持时长、帧数与正确画面', async () => {
    const dir = tempDir('plein-compose-long-tail-')
    const clip = join(dir, 'long.webm')
    ff(
      '-f',
      'lavfi',
      '-i',
      "color=c=blue:s=32x32:d=300:r=1,drawbox=c=red:t=fill:enable='gte(t,298)'",
      '-c:v',
      'libvpx-vp9',
      '-deadline',
      'realtime',
      '-threads',
      '1',
      clip,
    )
    const info = await probeMedia(clip)
    expect(info.duration).toBeCloseTo(300, 2)
    const spec: ComposeSpec = {
      width: 320,
      height: 180,
      fps: 30,
      clips: [{ asset: ref('long', 'video'), in: 298, out: 300, speed: 2, volume: 0 }],
      audio: [],
    }
    const out = await composeVideo(spec, { clips: [clip], audio: [] }, { clips: [info] }, dir, {
      signal: new AbortController().signal,
    })
    const actual = JSON.parse(
      execFileSync(
        mediaToolPaths().ffprobe,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-count_frames',
          '-show_entries',
          'stream=duration,nb_read_frames',
          '-of',
          'json',
          out.file,
        ],
        { encoding: 'utf8' },
      ),
    ) as { streams: Array<{ duration: string; nb_read_frames: string }> }
    expect(Number(actual.streams[0]!.duration)).toBeCloseTo(1, 2)
    expect(out.duration).toBe(1)
    expect(Number(actual.streams[0]!.nb_read_frames)).toBe(30)
    for (const time of [0, 0.9]) {
      const pixel = pixelAt(out.file, time, 160, 90)
      expect(pixel).toHaveLength(3)
      expect(pixel[0]).toBeGreaterThan(230)
      expect(pixel[1]).toBeLessThan(20)
      expect(pixel[2]).toBeLessThan(20)
    }
  }, 30_000)

  it('逐段转场、变速、配乐包络和响度标准化', async () => {
    const dir = tempDir()
    const encoder = await h264Args()
    const clips = [0, 1, 2, 3].map((i) => {
      const file = join(dir, `c${i}.mp4`)
      ff(
        ...['-f', 'lavfi', '-i', `testsrc2=s=320x240:d=2:r=25`],
        ...['-f', 'lavfi', '-i', `sine=f=${300 + i * 200}:d=2`],
        ...encoder,
        '-shortest',
        file,
      )
      return file
    })
    const music = join(dir, 'm.wav')
    ff('-f', 'lavfi', '-i', 'sine=f=220:d=1.5', music)
    const spec: ComposeSpec = {
      width: 320,
      height: 240,
      fps: 25,
      clips: [
        { asset: ref('a', 'video'), in: 0, volume: 1, speed: 2 },
        { asset: ref('b', 'video'), in: 0, volume: 1, transition: { type: 'wipe', duration: 0.4 } },
        { asset: ref('c', 'video'), in: 0, volume: 1, transition: { type: 'fade', duration: 0.6 } },
        {
          asset: ref('d', 'video'),
          in: 0,
          volume: 1,
          transition: { type: 'dissolve', duration: 0.4 },
        },
      ],
      audio: [
        {
          asset: ref('m', 'audio'),
          start: 0,
          volume: 0.5,
          loop: true,
          fadeOut: 1,
          envelope: [
            [1, 1],
            [1.2, 0.3],
            [2, 0.3],
            [2.4, 1],
          ],
        },
      ],
      loudnorm: true,
    }
    const info = { duration: 2, hasVideo: true, hasAudio: true }
    const out = await composeVideo(
      spec,
      { clips, audio: [music] },
      { clips: [info, info, info, info] },
      dir,
      { signal: new AbortController().signal },
    )
    // 1（两倍速）+ 2 - 0.4（划像重叠）+ 2（经黑场 concat）+ 2 - 0.4（再叠化）
    expect(out.duration).toBeCloseTo(6.2, 2)
    const probe = await probeMedia(out.file)
    expect(probe.duration).toBeCloseTo(6.2, 1)
    // 成片响度在 -14 LUFS 附近（短片段上单遍 loudnorm 有一两 LU 的误差）
    const { stderr } = spawnSync(
      ffmpegBin(),
      ['-hide_banner', '-nostats', '-i', out.file, '-af', 'ebur128', '-f', 'null', '-'],
      { encoding: 'utf8' },
    )
    const integrated = Number(/Summary:[\s\S]*?I:\s+(-?[\d.]+) LUFS/.exec(stderr)?.[1])
    expect(integrated).toBeGreaterThan(-17)
    expect(integrated).toBeLessThan(-11)
  }, 60_000)

  it('画面都没有声音、也没有配音配乐时开着响度标准化也能合成', async () => {
    const dir = tempDir()
    const clip = join(dir, 'silent.mp4')
    ff('-f', 'lavfi', '-i', 'testsrc2=s=160x120:d=1:r=25', ...(await h264Args()), clip)
    const spec: ComposeSpec = {
      width: 160,
      height: 120,
      fps: 25,
      clips: [0, 1].map(() => ({ asset: ref('a', 'video'), in: 0, volume: 1 })),
      audio: [],
      loudnorm: true,
    }
    const info = { duration: 1, hasVideo: true, hasAudio: false }
    const out = await composeVideo(
      spec,
      { clips: [clip, clip], audio: [] },
      { clips: [info, info] },
      dir,
      {
        signal: new AbortController().signal,
      },
    )
    expect((await probeMedia(out.file)).hasAudio).toBe(true)
  }, 60_000)
})

describe.skipIf(!ffmpeg)('transparent overlay composition', () => {
  it('真实 alpha、定位缩放、层序、透明度、独立入点速度和半开时间窗口；忽略叠加音轨', async () => {
    const dir = tempDir()
    const base = join(dir, 'blue.mp4')
    const overlay = join(dir, 'alpha.mov')
    ff('-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=30:d=2', ...(await h264Args()), base)
    // 左半红色实心、右半透明；音轨是明显正弦波，成片必须仍为静音。
    ff(
      '-f',
      'lavfi',
      '-i',
      'color=c=black@0:s=80x60:r=30:d=3,format=rgba,drawbox=x=0:y=0:w=40:h=60:c=red:t=fill:replace=1',
      '-f',
      'lavfi',
      '-i',
      'sine=f=880:d=3',
      '-c:v',
      'qtrle',
      '-pix_fmt',
      'argb',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      overlay,
    )
    const layer = {
      id: 'red',
      asset: ref('alpha', 'video'),
      start: 0.5,
      duration: 1,
      in: 0.5,
      speed: 2,
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
      opacity: 0.5,
    }
    const spec: ComposeSpec = {
      width: 160,
      height: 120,
      fps: 30,
      clips: [{ asset: ref('blue', 'video'), in: 0, volume: 1 }],
      audio: [],
      overlays: [layer, { ...layer, id: 'front', x: 0.5, opacity: 1 }],
    }
    const out = await composeVideo(
      spec,
      { clips: [base], audio: [], overlays: [overlay, overlay] },
      {
        clips: [{ duration: 2, hasVideo: true, hasAudio: false }],
        overlays: Array(2).fill(await probeMedia(overlay)),
      },
      dir,
      { signal: new AbortController().signal },
    )
    const pixel = (time: number, x: number, y: number) => pixelAt(out.file, time, x, y)
    const blue = (p: number[]) => {
      expect(p[0]).toBeLessThan(20)
      expect(p[2]).toBeGreaterThan(230)
    }
    blue(pixel(0.4, 50, 40))
    const half = pixel(0.7, 50, 40)
    expect(half[0]).toBeGreaterThan(105)
    expect(half[0]).toBeLessThan(150)
    expect(half[2]).toBeGreaterThan(105)
    expect(half[2]).toBeLessThan(150)
    // later layer wins and the transparent right half exposes the blue base.
    const top = pixel(0.7, 90, 40)
    expect(top[0]).toBeGreaterThan(230)
    expect(top[2]).toBeLessThan(20)
    blue(pixel(0.7, 130, 40))
    blue(pixel(0.7, 50, 100))
    blue(pixel(1.5, 50, 40))
    const audio = execFileSync(ffmpegBin(), [
      '-v',
      'error',
      '-i',
      out.file,
      '-vn',
      '-f',
      'f32le',
      'pipe:1',
    ])
    const values = new Float32Array(audio.buffer, audio.byteOffset, audio.length / 4)
    expect(values.reduce((max, v) => Math.max(max, Math.abs(v)), 0)).toBeLessThan(0.0001)
    expect((await probeMedia(out.file)).duration).toBeCloseTo(2, 1)
  }, 60_000)

  it('叠加源的入点与速度决定真实色彩切换，背景时间不二次变速', async () => {
    const dir = tempDir(),
      base = join(dir, 'base.mp4'),
      source = join(dir, 'changing.mov')
    ff('-f', 'lavfi', '-i', 'color=c=black:s=160x120:r=30:d=2', ...(await h264Args()), base)
    ff(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x120:r=30:d=1',
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=160x120:r=30:d=1',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0,format=argb[v]',
      '-map',
      '[v]',
      '-c:v',
      'qtrle',
      source,
    )
    const spec: ComposeSpec = {
      width: 160,
      height: 120,
      fps: 30,
      clips: [{ asset: ref('base', 'video'), in: 0, volume: 0 }],
      audio: [],
      overlays: [
        {
          id: 'time',
          asset: ref('source', 'video'),
          start: 0.4,
          duration: 1,
          in: 0.5,
          speed: 1.5,
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          opacity: 1,
        },
      ],
    }
    const info = { duration: 2, hasVideo: true, hasAudio: false }
    const out = await composeVideo(
      spec,
      { clips: [base], audio: [], overlays: [source] },
      { clips: [info], overlays: [info] },
      dir,
      { signal: new AbortController().signal },
    )
    const pixel = (time: number) => pixelAt(out.file, time, 40, 40)
    expect(Math.max(...pixel(0.3))).toBeLessThan(12)
    expect(pixel(0.55)[0]).toBeGreaterThan(230)
    expect(pixel(1)[1]).toBeGreaterThan(100)
    expect(pixel(1)[0]).toBeLessThan(20)
    expect(Math.max(...pixel(1.4))).toBeLessThan(12)
  }, 60_000)

  it('长音轨不能补足叠加视频，合法变速时覆盖到指定的末帧', async () => {
    const dir = tempDir(),
      base = join(dir, 'base.mp4'),
      overlay = join(dir, 'overlay.mp4')
    const encoder = await h264Args()
    ff('-f', 'lavfi', '-i', 'color=c=blue:d=1.2:s=64x36:r=30', ...encoder, base)
    ff(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:d=1:s=64x36:r=30',
      '-f',
      'lavfi',
      '-i',
      'sine=f=440:d=1.2',
      ...encoder,
      '-c:a',
      'aac',
      overlay,
    )
    const infos = { clips: [await probeMedia(base)], overlays: [await probeMedia(overlay)] }
    expect(infos.overlays[0]).toMatchObject({ duration: 1.2, videoDuration: 1 })
    const spec: ComposeSpec = {
      width: 64,
      height: 36,
      fps: 30,
      clips: [{ asset: ref('blue', 'video'), in: 0, volume: 1 }],
      audio: [],
      overlays: [
        {
          id: 'layer',
          asset: ref('red', 'video'),
          start: 0,
          in: 0,
          duration: 1.2,
          speed: 1,
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          opacity: 1,
        },
      ],
    }
    const run = () =>
      composeVideo(spec, { clips: [base], audio: [], overlays: [overlay] }, infos, dir, {
        signal: new AbortController().signal,
      })
    await expect(run()).rejects.toThrow('源素材不足')
    Object.assign(spec.overlays![0]!, { start: 0.7, duration: 0.5, speed: 2 })
    expect(decodedColors((await run()).file)).toEqual([
      ...Array(21).fill('blue'),
      ...Array(15).fill('red'),
    ])
  }, 30_000)

  it('源窗口不足、非视频和非有限几何在启动 FFmpeg 之前阻断', () => {
    const overlay = {
      id: 'bad',
      asset: ref('x', 'video'),
      start: 0,
      duration: 1,
      in: 0.5,
      speed: 2,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      opacity: 1,
    }
    const spec: ComposeSpec = {
      width: 160,
      height: 120,
      fps: 30,
      clips: [],
      audio: [],
      overlays: [overlay],
    }
    expect(() =>
      validateComposeOverlays(spec, [{ duration: 1, hasVideo: true, hasAudio: false }], 2),
    ).toThrow('源素材不足')
    expect(() =>
      validateComposeOverlays(spec, [{ duration: 3, hasVideo: false, hasAudio: true }], 2),
    ).toThrow('不是视频')
    expect(() =>
      validateComposeOverlays(spec, [{ duration: 3, hasVideo: true, hasAudio: true }], 2),
    ).toThrow('源素材不足')
    const many = {
      ...spec,
      overlays: Array.from({ length: 201 }, () => ({ ...overlay, in: 0, speed: 1 })),
    }
    const infos = many.overlays.map(() => ({ duration: 3, hasVideo: true, hasAudio: false }))
    expect(() => validateComposeOverlays(many, infos, 2)).toThrow('200')
    expect(() => validateComposeOverlays(many, infos, 2, true)).not.toThrow()
    overlay.x = NaN
    expect(() =>
      validateComposeOverlays(spec, [{ duration: 3, hasVideo: true, hasAudio: false }], 2),
    ).toThrow('时间或位置不合法')
  })
})
