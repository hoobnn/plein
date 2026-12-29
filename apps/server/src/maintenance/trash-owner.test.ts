import { utimes } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { expect, it } from 'vite-plus/test'
import { user } from '../storage/schema'
import { bootServer } from '../testing'

it('首次迁移到账号后，旧回收站的 local 素材归当前所有者，同内容合并用途', async () => {
  const f = await bootServer()
  const { assets, db, maintenance } = f.server
  const before = new Date(Date.now() - 60 * 86_400_000)
  async function add(name: string) {
    const item = await assets.ingest('local', Readable.from([name]), {
      name,
      mime: 'application/octet-stream',
    })
    db.$client.prepare('UPDATE assets SET created_at=? WHERE id=?').run(before.valueOf(), item.id)
    await utimes(assets.originalPath(item.id), before, before)
    return item
  }
  const original = await add('原件')
  const same = await add('相同内容')
  const batch = await maintenance!.cleanup((await maintenance!.preview()).token)
  expect(batch.assets).toBe(2)
  await add('仍在库中')
  db.insert(user)
    .values({
      id: 'account',
      name: '本机所有者',
      email: 'owner@example.test',
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .run()
  await f.close()

  // 启动走真实所有权迁移，重新导入同内容作预设，随后才从旧回收站恢复。
  const next = await bootServer({ dataDir: f.dataDir })
  const app = next.server
  expect(
    app.db.$client.prepare("SELECT owner_id FROM assets WHERE name='仍在库中'").pluck().get(),
  ).toBe('account')
  app.assets.insert(app.db, 'account', same, 'preset')
  await app.maintenance!.restoreTrash(batch.id!)
  expect(app.assets.get('account', original.id)?.name).toBe('原件')
  expect(app.assets.get('local', original.id)).toBeNull()
  expect(app.assets.scope('account', same.id)).toBe('both')
  expect(app.assets.get('local', same.id)).toBeNull()
  expect((await app.maintenance!.status()).trash).toEqual([])
})
