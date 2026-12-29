import Database from 'better-sqlite3'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vite-plus/test'
import { bootServer, createCanvas } from '../testing'

it('历史结果不在用量索引里；旧输入回退、取消、恢复和事务回滚保持一致', async () => {
  const { server, dataDir } = await bootServer()
  const { id } = await createCanvas(server)
  const jobs = server.runs.store
  const db = server.db.$client
  const insert =
    db.prepare(`INSERT INTO jobs(id, owner_id, canvas_id, node_id, node_type, status, calls, input, created_at)
    VALUES (?, 'local', ?, 'speech', 'plein/speech', ?, ?, ?, 1)`)
  const history = JSON.stringify({
    one: {
      state: 'done',
      credentialId: 'one',
      result: { assets: [], outputs: [{ type: 'text', text: 'x'.repeat(2000) }] },
    },
  })
  const legacy = JSON.stringify({ model: { provider: 'acme/old' } })
  db.transaction(() => {
    for (let i = 0; i < 2000; i++) insert.run(`past-${i}`, id, 'succeeded', history, legacy)
    insert.run(
      'current',
      id,
      'canceled',
      JSON.stringify({
        first: { state: 'pending', remoteId: 'r', credentialId: 'one' },
        second: { state: 'unknown', provider: 'acme/new', credentialId: 'two' },
        third: { state: 'done', credentialId: 'one', result: { assets: [], outputs: [] } },
      }),
      legacy,
    )
  })()
  const usage = { 'acme/old': { one: 1 }, 'acme/new': { two: 1 } }
  expect(jobs.credentialUsage()).toEqual(usage)
  expect(db.prepare('SELECT count(*) FROM pending_credentials').pluck().get()).toBe(2)
  jobs.update('current', { recovery: JSON.stringify({ dismissed: true }) })
  expect(jobs.credentialUsage()).toEqual({})
  jobs.update('current', { recovery: null })
  expect(() =>
    db.transaction(() => {
      jobs.journal('current').delete('first')
      expect(jobs.credentialUsage()).toEqual({ 'acme/new': { two: 1 } })
      throw new Error('rollback')
    })(),
  ).toThrow('rollback')
  expect(jobs.credentialUsage()).toEqual(usage)
  const pending = JSON.stringify({
    fourth: { state: 'fetched', credentialId: 'two', provider: 'acme/new', outputs: [] },
  })
  insert.run('later', id, 'failed', pending, null)
  expect(jobs.credentialUsage()['acme/new']).toEqual({ two: 2 })
  jobs.journal('current').set('second', {
    state: 'done',
    credentialId: 'two',
    provider: 'acme/new',
    result: { assets: [], outputs: [] },
  })
  expect(jobs.credentialUsage()).toEqual(usage)
  db.prepare('DELETE FROM jobs WHERE id = ?').run('later')
  expect(jobs.credentialUsage()).toEqual({ 'acme/old': { one: 1 } })
  const other = new Database(join(dataDir, 'plein.db'))
  onTestFinished(() => {
    other.close()
  })
  other.prepare('UPDATE jobs SET calls = ? WHERE id = ?').run(pending, 'current')
  expect(jobs.credentialUsage()).toEqual({ 'acme/new': { two: 1 } })
})
