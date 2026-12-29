import { cp, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vite-plus/test'
import { openDb } from '../storage/db'
import { bootServer, tempDir } from '../testing'

it('在线备份与停服后拷贝整个目录均保留最近一次 WAL 检查点之后新增的项目', async () => {
  const { server, dataDir, close } = await bootServer()
  const db = server.db.$client
  db.pragma('wal_checkpoint(TRUNCATE)')
  db.prepare('INSERT INTO projects(id,owner_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run(
    'recent',
    'local',
    '新项目',
    1,
    1,
  )
  expect((await stat(join(dataDir, 'plein.db-wal'))).size).toBeGreaterThan(0)

  function checkProject(dir: string) {
    const copy = openDb(dir, true).$client
    try {
      expect(copy.prepare('SELECT title FROM projects WHERE id=?').pluck().get('recent')).toBe(
        '新项目',
      )
    } finally {
      copy.close()
    }
  }

  const service = server.maintenance!
  const backup = await service.backup()
  checkProject((await service.restoreCopy(backup.id)).path)

  await close()
  const destination = join(tempDir(), 'copy')
  await cp(dataDir, destination, { recursive: true })
  checkProject(destination)
})
