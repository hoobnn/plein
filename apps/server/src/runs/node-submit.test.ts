import { addResults, connect, setParams } from '@plein/doc'
import { mockProvider } from '@plein/providers'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import * as Y from 'yjs'
import { addNode, bootServer, createCanvas, mockSettings, request, until } from '../testing'

afterEach(() => {
  vi.restoreAllMocks()
})

it.each(['retry', 'edit', 'direct', 'unprepared'])(
  '单节点未传 expect 也锁定受理时的实际输入，排队后改动不能增加调用 %s',
  async (scenario) => {
    const { server } = await bootServer({ env: { PLEIN_MAX_JOBS: '1' } })
    mockSettings(server, { latencyMs: 0 })
    const { id, doc } = await createCanvas(server)
    const blocker = addNode(doc, 'plein/video', {
      params: { mode: 'text', prompt: 'hold', count: 1 },
    })
    const target = addNode(doc, 'plein/video', { params: { mode: 'text', prompt: 'A', count: 1 } })
    let retryOf: string | undefined
    let upstream: string | undefined
    if (scenario === 'unprepared') {
      upstream = addNode(doc, 'plein/image')
      setParams(doc, target, { mode: 'reference' })
      expect(connect(doc, [upstream, 'images'], [target, 'images'])).toBeTruthy()
    } else if (scenario !== 'direct') {
      setParams(doc, target, { model: 'unknown:model' })
      retryOf = server.runs.start(id, target, 'local')
      expect(await server.runs.wait(retryOf)).toBe('failed')
      await until(() => !server.runs.isRunning(id, target))
      setParams(doc, target, { model: 'plein/mock:video' })
    }
    const seen = await server.runs.preview(id, target, 'local')
    expect(seen.status).toBe(upstream ? 'unprepared' : 'ready')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const original = mockProvider.submit
    const submit = vi.spyOn(mockProvider, 'submit').mockImplementationOnce(async (req, ctx) => {
      await gate
      return original(req, ctx)
    })
    const hold = server.runs.start(id, blocker, 'local')
    let runId: string
    try {
      await until(() => submit.mock.calls.length)
      const expectSnapshot = Buffer.from(Y.encodeSnapshot(Y.snapshot(doc.ydoc))).toString('base64')
      const response = await request(server, `/api/canvases/${id}/nodes/${target}/run`, {
        method: 'POST',
        body: JSON.stringify({ retryOf, expectSnapshot }),
      })
      expect(response.status).toBe(202)
      runId = ((await response.json()) as { runId: string }).runId
      const queued = server.runs.store.get(runId)!
      expect(queued.status).toBe('queued')
      expect(JSON.parse(queued.expect!)).toMatchObject(
        upstream ? { unprepared: true } : { inputHash: seen.inputHash },
      )
      if (upstream) {
        addResults(doc, upstream, [
          {
            id: 'a',
            runId: 'r',
            at: 1,
            port: 'images',
            value: { type: 'image', assetId: 'a'.repeat(64) },
          },
        ])
      } else if (scenario !== 'retry') setParams(doc, target, { prompt: 'B', count: 4 })
    } finally {
      release()
    }
    expect(await server.runs.wait(hold)).toBe('succeeded')
    if (scenario === 'retry') {
      expect(await server.runs.wait(runId)).toBe('succeeded')
      expect(submit.mock.calls.map(([req]) => req.input)).toMatchObject([
        { prompt: 'hold' },
        { prompt: 'A' },
      ])
    } else {
      expect(await server.runs.wait(runId)).toBe('failed')
      expect(doc.get(target)?.run?.errorCode).toBe('input_changed')
      expect(server.runs.list(id).jobs.find((job) => job.id === runId)?.recovery?.state).toBe(
        'review',
      )
      expect(submit).toHaveBeenCalledTimes(1)
    }
  },
)
