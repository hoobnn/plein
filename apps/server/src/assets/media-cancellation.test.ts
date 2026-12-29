import { corePlugin } from '@plein/nodes'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { PluginMedia } from '../plugins/plugin-media'
import type { AssetStore } from './store'
import { tempDir } from '../testing'
import { ffmpeg, setMediaTools, withMediaAbort, videoPacketTimes } from './media'

afterEach(() => setMediaTools({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }))
function compositionProbe() {
  const dir = tempDir('plein-compose-probes-')
  const log = join(dir, 'probes')
  const executable = join(dir, 'ffprobe')
  writeFileSync(log, '')
  writeFileSync(
    executable,
    `#!${process.execPath}
const fs = require('node:fs')
if (process.argv.includes('-version')) process.exit(0)
const id = process.argv.at(-1)
fs.appendFileSync(${JSON.stringify(log)}, process.pid + ' ' + id + '\\n')
if(id.endsWith('0')) {
  console.log(JSON.stringify({streams:[{codec_type:'video',duration:'1'}],format:{duration:'1.2'}}))
} else setTimeout(() => process.exit(1), 30000)
`,
    { mode: 0o755 },
  )
  setMediaTools({ ffmpeg: executable, ffprobe: executable })
  const cancel = new AbortController()
  const assets = {
    get: (_owner: string, id: string) => ({ id }),
    originalPath: (id: string) => id,
    tempDir: () => {
      throw new Error('到达合成')
    },
  } as unknown as AssetStore
  return {
    cancel,
    media: new PluginMedia(assets).services(corePlugin.manifest, 'local', cancel.signal).media,
    log: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    spec: (ids: number[]) => ({
      width: 64,
      height: 36,
      fps: 30,
      audio: [],
      clips: ids.map((id) => ({
        asset: { assetId: id.toString(16).padStart(64, '0'), kind: 'video' as const },
        in: 0,
        volume: 1,
      })),
    }),
  }
}

it('同一任务的重复实例、读取与合成共用探测，调用者无法修改缓存', async () => {
  const f = compositionProbe()
  const spec = f.spec(Array(100).fill(0))
  const first = await f.media.probe(spec.clips[0]!.asset)
  first.hasVideo = false
  await expect(f.media.compose(spec)).rejects.toThrow('到达合成')
  expect(f.log()).toHaveLength(1)
})

it('合成前探测限制并发，取消时等待所有在途 ffprobe 退出，队列不再启动', async () => {
  const f = compositionProbe()
  const pending = f.media.compose(f.spec([1, 1, 2, 3, 4, 5, 6, 7]))
  const observed = expect(pending).rejects.toThrow('取消合成')
  try {
    await vi.waitFor(() => expect(f.log()).toHaveLength(4), { timeout: 3000 })
  } finally {
    f.cancel.abort(new Error('取消合成'))
    await observed
  }
  expect(
    f
      .log()
      .map((line) => Number(line.split(' ')[1]))
      .sort((a, b) => a - b),
  ).toEqual([1, 2, 3, 4])
  for (const line of f.log()) expect(() => process.kill(Number(line.split(' ')[0]), 0)).toThrow()
}, 10_000)

function fake() {
  const dir = tempDir('plein-ffmpeg-cancel-')
  const executable = join(dir, 'ffmpeg')
  writeFileSync(
    executable,
    `#!${process.execPath}\nconst fs=require('node:fs');const probe=process.argv.includes('-show_entries');const out=process.argv.at(probe?-1:-2);fs.writeFileSync(out+'.started',String(process.pid));setTimeout(()=>fs.writeFileSync(out,'done'),probe?30000:Number(process.argv.at(-1)));\n`,
  )
  chmodSync(executable, 0o755)
  setMediaTools({ ffmpeg: executable, ffprobe: executable })
  return dir
}
it('取消只结束自己的ffmpeg子进程，等待进程退出再释放；同时运行的加工正常完成', async () => {
  const dir = fake()
  const controller = new AbortController()
  const cancelled = join(dir, 'cancelled')
  const kept = join(dir, 'kept')
  const pending = withMediaAbort(controller.signal, () => ffmpeg([cancelled, '30000']))
  const observed = expect(pending).rejects.toThrow('取消本次加工')
  const parallel = ffmpeg([kept, '50'])
  await vi.waitFor(() => expect(existsSync(cancelled + '.started')).toBe(true))
  const pid = Number(readFileSync(cancelled + '.started', 'utf8'))
  controller.abort(new Error('取消本次加工'))
  await observed
  await parallel
  expect(existsSync(cancelled)).toBe(false)
  expect(readFileSync(kept, 'utf8')).toBe('done')
  expect(() => process.kill(pid, 0)).toThrow()
})
it('逐包PTS核验也响应取消，并等待ffprobe真正退出', async () => {
  const dir = fake()
  const controller = new AbortController()
  const file = join(dir, 'probe')
  const pending = withMediaAbort(controller.signal, () => videoPacketTimes(file))
  const observed = expect(pending).rejects.toThrow('取消时间戳核验')
  await vi.waitFor(() => expect(existsSync(file + '.started')).toBe(true))
  const pid = Number(readFileSync(file + '.started', 'utf8'))
  controller.abort(new Error('取消时间戳核验'))
  await observed
  expect(existsSync(file)).toBe(false)
  expect(() => process.kill(pid, 0)).toThrow()
})
it('预先取消的请求不启动ffmpeg，也不影响后续无signal调用', async () => {
  const dir = fake()
  const controller = new AbortController()
  controller.abort(new Error('已取消'))
  const out = join(dir, 'never-started')
  await expect(withMediaAbort(controller.signal, () => ffmpeg([out, '10']))).rejects.toThrow(
    '已取消',
  )
  expect(existsSync(out + '.started')).toBe(false)
  await ffmpeg([join(dir, 'next'), '10'])
  expect(readFileSync(join(dir, 'next'), 'utf8')).toBe('done')
})
