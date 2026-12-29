import Database from 'better-sqlite3'
import { expect, it } from 'vite-plus/test'
import { Rooms, sqliteDocStore } from '../sync/rooms'
import { getCanvas, getProject, insertCanvas, insertProject } from './canvases'
import { wrapDb } from './db'

it('关闭时只给未落盘的编辑刷新修改时间，压缩旧增量不改变项目默认画布', () => {
  const db = wrapDb(new Database(':memory:'))
  const rooms = new Rooms(sqliteDocStore(db))
  try {
    const project = insertProject(db, 'local', 'P')
    const a = insertCanvas(db, 'local', project, 'A')
    const b = insertCanvas(db, 'local', project, 'B')
    const other = rooms.get(b)
    other.doc.getMap('content').set('k', 'b')
    other.flush()
    db.$client.prepare('UPDATE canvases SET updated_at = CASE id WHEN ? THEN 1 ELSE 2 END').run(a)
    expect(getProject(db, 'local', project)?.lastCanvasId).toBe(b)
    rooms.get(a).doc.getMap('content').set('k', 'a')
    rooms.closeAll()
    expect(getProject(db, 'local', project)?.lastCanvasId).toBe(a)
    expect(getCanvas(db, 'local', b)?.updated_at).toBe(2)
    expect(rooms.get(a).doc.getMap('content').get('k')).toBe('a')
  } finally {
    rooms.closeAll()
    db.$client.close()
  }
})
