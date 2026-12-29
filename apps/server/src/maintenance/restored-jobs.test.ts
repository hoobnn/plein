import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mockProvider } from '@plein/providers'
import { expect, it, vi } from 'vite-plus/test'
import { parseRecovery } from '../runs/recovery'
import { addNode, bootServer, createCanvas, mockSettings, until } from '../testing'

it('恢复旧快照只保留核查线索，不重新提交已在快照之后完成的排队任务', async () => {
  const f = await bootServer({ config: { maxJobs: 1 } })
  const { server, dataDir } = f
  mockSettings(server, {})
  const { id, doc } = await createCanvas(server)
  const first = addNode(doc, 'plein/image', { params: { prompt: 'A' } })
  const next = addNode(doc, 'plein/image', { params: { prompt: 'B' } })
  const waiting = addNode(doc, 'plein/image', { params: { prompt: 'C' } })
  const submit = mockProvider.submit
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  const spy = vi.spyOn(mockProvider, 'submit').mockImplementation(async (req, ctx) => {
    if ('prompt' in req.input && req.input.prompt === 'A') await gate
    return submit.call(mockProvider, req, ctx)
  })
  try {
    const a = server.runs.start(id, first, 'local')
    const b = server.runs.start(id, next, 'local')
    await until(() => spy.mock.calls.length === 1)
    const backup = await server.maintenance!.backup()
    expect(server.runs.store.get(b)).toMatchObject({ status: 'queued', calls: '{}' })
    resume()
    expect(await Promise.all([server.runs.wait(a), server.runs.wait(b)])).toEqual([
      'succeeded',
      'succeeded',
    ])
    expect(spy).toHaveBeenCalledTimes(2)
    const copy = await server.maintenance!.restoreCopy(backup.id)
    await server.maintenance!.scheduleRestore(backup.id)
    doc.destroy()
    await f.close()

    for (const root of [copy.path, dataDir]) {
      const restored = await bootServer({ dataDir: root })
      const { runs, rooms } = restored.server
      expect(runs.store.active()).toEqual([])
      expect(parseRecovery(runs.store.get(a)!.recovery).state).toBe('submit_unknown')
      expect(parseRecovery(runs.store.get(b)!.recovery).state).toBe('review')
      expect(runs.store.get(b)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('核对平台记录'),
      })
      expect(rooms.withDoc(id, (doc) => doc.get(next)?.run?.status)).toBe('failed')
      expect(existsSync(join(root, 'maintenance', 'restored-jobs'))).toBe(false)
      await restored.close()
    }
    expect(spy).toHaveBeenCalledTimes(2)

    // 正常重启仍可续跑恢复以后新建的排队任务，旧标记不会拦截。
    const before = await bootServer({ dataDir })
    const epoch = join(dataDir, 'maintenance', 'sync-epoch')
    const original = await readFile(epoch, 'utf8')
    before.server.runs.store.insert({
      id: 'ordinary',
      canvasId: id,
      ownerId: 'local',
      nodeId: waiting,
      nodeType: 'plein/image',
    })
    await before.close()
    const ordinary = await bootServer({ dataDir })
    expect(await ordinary.server.runs.wait('ordinary')).toBe('succeeded')
    expect(spy.mock.calls.map(([req]) => 'prompt' in req.input && req.input.prompt)).toEqual([
      'A',
      'B',
      'C',
    ])
    expect(await readFile(epoch, 'utf8')).toBe(original)
  } finally {
    resume()
    spy.mockRestore()
  }
})

it('恢复时保留已受理任务的远端编号，暂停批次的待提交项和运行中项', async () => {
  const f = await bootServer()
  const { server, dataDir } = f
  const { id, doc } = await createCanvas(server)
  const node = addNode(doc, 'plein/image')
  const store = server.runs.store
  store.insertGroup({
    id: 'g',
    ownerId: 'local',
    canvasId: id,
    frameId: 'frame',
    options: { video: false, force: false },
    targets: [node, 'waiting', 'done'],
  })
  server.db.$client
    .prepare(`INSERT INTO batch_items(group_id,node_id,seq,stage,outcome,updated_at)
    VALUES ('g',?,1,'run','running',1),('g','waiting',2,'run','pending',1),('g','done',3,'run','succeeded',1)`)
    .run(node)
  store.insert({
    id: 'job',
    ownerId: 'local',
    canvasId: id,
    nodeId: node,
    nodeType: 'plein/image',
    groupId: 'g',
  })
  const calls = JSON.stringify({ first: { state: 'pending', remoteId: 'accepted' } })
  server.db.$client.prepare("UPDATE jobs SET status='running', calls=? WHERE id='job'").run(calls)
  const backup = await server.maintenance!.backup()
  await server.maintenance!.scheduleRestore(backup.id)
  doc.destroy()
  await f.close()
  const restored = await bootServer({ dataDir })
  const jobs = restored.server.runs.store
  expect(jobs.activeGroups()).toEqual([])
  expect(jobs.get('job')?.calls).toBe(calls)
  expect(parseRecovery(jobs.get('job')!.recovery)).toMatchObject({
    state: 'remote_pending',
    remoteId: 'accepted',
  })
  expect(jobs.batchItems('g').map((row) => row.outcome)).toEqual(['review', 'review', 'succeeded'])
  expect(JSON.parse(jobs.group('g')!.summary!)).toMatchObject({ succeeded: 1, review: 2 })
})
