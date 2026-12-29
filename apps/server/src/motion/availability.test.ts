import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CaptionLayerParams, MotionParams } from '@plein/nodes'
import type { MediaCapsInfo } from '@plein/protocol'
import { expect, it, vi } from 'vite-plus/test'
import { mediaToolPaths, setMediaTools } from '../assets/media'
import { bootServer, request, tempDir } from '../testing'
import { renderCaptionLayer } from './captions'
import { motionChromePath, motionRendererStatus } from './identity'
import { renderMotion } from './render'

it('媒体能力接口检查实际 worker 路径，未安装或无法执行 Chrome 不影响普通字幕能力', async () => {
  const dir = tempDir()
  const ffmpeg = join(dir, 'ffmpeg')
  const chrome = join(dir, 'chrome')
  const marker = join(dir, 'chrome.started')
  writeFileSync(ffmpeg, "#!/bin/sh\necho ' ... ass V->V'\n", { mode: 0o755 })
  const original = mediaToolPaths()
  try {
    const { server } = await bootServer({
      config: { ffmpegPath: ffmpeg, ffprobePath: process.execPath },
    })
    const caps = async () => {
      const response = await request(server, '/api/media/caps')
      expect(response.status).toBe(200)
      return (await response.json()) as MediaCapsInfo
    }
    for (const path of ['chrome', dir, chrome]) {
      vi.stubEnv('PLEIN_HYPERFRAMES_CHROME_PATH', path)
      expect(await caps()).toMatchObject({
        ffmpeg: true,
        subtitles: true,
        motionRenderer: {
          ready: false,
          missing: 'chrome',
          message: expect.stringContaining('PLEIN_HYPERFRAMES_CHROME_PATH'),
        },
      })
    }
    writeFileSync(chrome, '#!/bin/sh\ntouch "$0.started"\n', { mode: 0o644 })
    expect((await caps()).motionRenderer).toMatchObject({ ready: false, missing: 'chrome' })
    chmodSync(chrome, 0o755)
    expect(motionChromePath()).toBe(chrome)
    expect((await caps()).motionRenderer).toEqual({ ready: true })
    expect(existsSync(marker)).toBe(false)
    setMediaTools({ ffmpeg, ffprobe: join(dir, 'missing-ffprobe') })
    expect((await caps()).motionRenderer).toMatchObject({ ready: false, missing: 'ffprobe' })
    expect(
      motionRendererStatus({ chromePath: chrome, ffmpeg: 'ffmpeg', ffprobe: ffmpeg }),
    ).toMatchObject({ ready: false, missing: 'ffmpeg' })
  } finally {
    setMediaTools(original)
    vi.unstubAllEnvs()
  }
})

it('两种实际渲染在创建工作目录和运行进程前复查依赖，缺浏览器不可自动重试', async () => {
  const dir = join(tempDir(), 'render')
  const tools = { ffmpeg: process.execPath, ffprobe: process.execPath }
  const failure = {
    code: 'motion_runtime_unavailable',
    retryable: false,
    message: expect.stringContaining('PLEIN_HYPERFRAMES_CHROME_PATH'),
  }
  await expect(renderMotion(MotionParams.parse({}), {}, dir, tools)).rejects.toMatchObject(failure)
  const captions = CaptionLayerParams.parse({
    width: 1280,
    height: 720,
    duration: 2,
    style: 'boxed',
    animation: 'pop',
    cues: [{ id: 'c1', source: 'clip', origin: 'manual', start: 0, end: 1, text: '测试' }],
  })
  await expect(renderCaptionLayer(captions, dir, tools)).rejects.toMatchObject(failure)
  expect(existsSync(dir)).toBe(false)
})
