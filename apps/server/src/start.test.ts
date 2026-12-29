import { setImmediate } from 'node:timers/promises'
import { mockProvider } from '@plein/providers'
import { expect, it, vi } from 'vite-plus/test'
import { addNode, bootServer, createCanvas, mockSettings, startTestServer } from './testing'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { resolve, promise }
}

it('上次端口被占用时不恢复任务，换端口成功后仅提交一次', async () => {
  const { server, dataDir, close } = await bootServer()
  mockSettings(server, {})
  const { id, doc } = await createCanvas(server)
  const nodeId = addNode(doc, 'plein/image', { params: { prompt: '开场', count: 1 } })
  const run = 'queued-at-shutdown'
  server.runs.store.insert({
    id: run,
    ownerId: 'local',
    canvasId: id,
    nodeId,
    nodeType: 'plein/image',
  })
  server.rooms.get(id).persistNow()
  doc.destroy()
  await close()

  const occupied = await startTestServer()
  const submit = vi.spyOn(mockProvider, 'submit')
  try {
    await expect(
      startTestServer({ dataDir, config: { port: occupied.port } }),
    ).rejects.toMatchObject({
      code: 'EADDRINUSE',
    })
    expect(submit).not.toHaveBeenCalled()
    const restarted = await startTestServer({ dataDir })
    expect(await restarted.server.runs.wait(run)).toBe('succeeded')
    expect(submit).toHaveBeenCalledOnce()
  } finally {
    submit.mockRestore()
  }
})

it('监听成功但应用初始化失败会释放端口', async () => {
  const first = await startTestServer()
  const port = first.port
  await first.close()
  await expect(startTestServer({ config: { port, desktopDataId: 'missing' } })).rejects.toThrow(
    '请连接已配置的 Plein 数据磁盘',
  )
  const restarted = await startTestServer({ config: { port } })
  expect(restarted.port).toBe(port)
})

it('关停先完成在途 HTTP 读取，再关闭数据库，同端口重启不复用旧连接', async () => {
  const running = await startTestServer()
  const entered = deferred()
  const resume = deferred()
  running.server.app.get('/shutdown-probe', async (c) => {
    entered.resolve()
    await resume.promise
    return c.json(running.server.db.$client.prepare('SELECT 1 AS value').get())
  })
  const response = fetch(`${running.base}/shutdown-probe`)
  await entered.promise
  const closing = running.close()
  try {
    expect(running.close()).toBe(closing)
    // 让关停任务经过异步清理；请求仍在真实 HTTP 连接上等待。
    await setImmediate()
    resume.resolve()
    const result = await response
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ value: 1 })
  } finally {
    resume.resolve()
    await response
    await closing
  }
  expect(running.server.db.$client.open).toBe(false)
  const restarted = await startTestServer({
    dataDir: running.dataDir,
    config: { port: running.port },
  })
  const session = await fetch(`${restarted.base}/api/session`)
  expect(session.status).toBe(200)
  expect(await session.json()).toMatchObject({ principal: { role: 'owner' } })
})
