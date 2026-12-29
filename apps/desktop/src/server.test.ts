import { EventEmitter, once } from 'node:events'
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { startServer } from './server'

const runtime = vi.hoisted(() => ({ profile: '', fork: vi.fn() }))
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => runtime.profile },
  utilityProcess: { fork: runtime.fork },
}))
vi.mock('./paths', () => ({ isDev: false }))
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) }
})

beforeEach(() => {
  runtime.profile = mkdtempSync(join(tmpdir(), 'plein-server-log-'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  rmSync(runtime.profile, { recursive: true, force: true })
})

function launch() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    postMessage: vi.fn(() => child.emit('exit', 0)),
  })
  runtime.fork.mockReturnValueOnce(child)
  const pending = startServer({ entry: 'main.mjs', cwd: runtime.profile }, runtime.profile)
  const ready = () => {
    child.emit('message', { type: 'ready', port: 1234, url: 'http://127.0.0.1:1234' })
    return pending
  }
  return { child, ready, pending }
}

it.each(['目录', '文件'])('日志%s不可用时仍启动服务，后续日志输出到控制台', async (kind) => {
  const logs = join(runtime.profile, 'logs')
  if (kind === '目录') writeFileSync(logs, '已占用')
  else mkdirSync(join(logs, 'server.log'), { recursive: true })
  const { child, ready } = launch()
  child.stderr.emit('data', Buffer.from('启动'))
  const server = await ready()
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalledOnce())
  const next = Buffer.from('仍在运行')
  child.stderr.emit('data', next)
  expect(process.stderr.write).toHaveBeenCalledWith(next)
  await server.stop()
  expect(child.postMessage).toHaveBeenCalledWith({ type: 'shutdown' })
})

it('日志写入中途失败后不再写出错的流，退出时也能继续接收余下的输出', async () => {
  const { child, ready } = launch()
  const stream = vi.mocked(createWriteStream).mock.results[0]!.value
  const write = vi.spyOn(stream, 'write')
  await once(stream, 'open')
  const server = await ready()
  child.stderr.emit('data', Buffer.from('第一条'))
  stream.destroy(Object.assign(new Error('磁盘空间不足'), { code: 'ENOSPC' }))
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalledOnce())
  child.stderr.emit('data', Buffer.from('第二条'))
  await server.stop()
  child.stderr.emit('data', Buffer.from('第三条'))
  expect(write).toHaveBeenCalledOnce()
  expect(process.stderr.write).toHaveBeenCalledTimes(3)
})

it('子进程退出时保留首次错误码并写完余留日志', async () => {
  const { child, pending } = launch()
  const closed = once(vi.mocked(createWriteStream).mock.results[0]!.value, 'close')
  child.stderr.emit('data', Buffer.from('无法监听'))
  child.emit('message', { type: 'error', message: '端口占用', code: 'EADDRINUSE' })
  child.emit('exit', 1)
  await expect(pending).rejects.toMatchObject({ message: '端口占用', code: 'EADDRINUSE' })
  await closed
  expect(readFileSync(join(runtime.profile, 'logs/server.log'), 'utf8')).toBe('无法监听')
})
