import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { API } from '@plein/protocol'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { bootServer, request, tempDir } from '../testing'
import * as media from './media'

afterEach(() => vi.restoreAllMocks())

describe.skipIf(!(await media.hasFfmpeg()))('视频音轨预览', () => {
  it.each(['aac', 'pcm_s16le', 'silent'])(
    '%s 只按需提取音轨，无声视频直接告知预览端',
    async (codec) => {
      const { server } = await bootServer()
      const src = join(tempDir('plein-audio-preview-'), 'test.mkv')
      await media.ffmpeg([
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=96x64:rate=10:duration=1',
        ...(codec === 'silent'
          ? ['-an']
          : [
              '-f',
              'lavfi',
              '-i',
              'sine=frequency=440:sample_rate=48000:duration=1',
              '-c:a',
              codec,
            ]),
        '-c:v',
        'mpeg4',
        src,
      ])
      const file = await server.assets.ingest('local', createReadStream(src), {
        name: 'test.mkv',
        mime: 'video/x-matroska',
      })
      expect(file.variants).not.toContain('audio-preview')
      const generate = vi.spyOn(media, 'videoAudioPreview')
      const path = API.assetVariant(file.id, 'audio-preview')
      const results = await Promise.all([request(server, path), request(server, path)])
      if (codec === 'silent') {
        expect(results.map((r) => r.status)).toEqual([204, 204])
        expect(generate).not.toHaveBeenCalled()
        return
      }
      for (const response of results) {
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('audio/mp4')
        expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
      }
      expect(generate).toHaveBeenCalledOnce()
      expect(generate.mock.calls[0]![2]).toBe(codec === 'aac')
      const output = await media.probeMedia(server.assets.variantPath(file.id, 'audio-preview'))
      expect(output).toMatchObject({ hasAudio: true, hasVideo: false, audioCodecs: ['aac'] })
      expect(output.duration).toBeCloseTo(1, 1)
      expect(server.assets.get('local', file.id)!.variants).toContain('audio-preview')
    },
  )
})
