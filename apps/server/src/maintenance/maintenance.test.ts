import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import {
  mkdtemp,
  mkdir,
  chmod,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createDoc, createElement } from '@plein/doc'
import { MaintenanceSettings } from '@plein/protocol'
import Database from 'better-sqlite3'
import * as Y from 'yjs'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { AssetStore } from '../assets/store'
import { storedOutputSpoolRefs } from '../assets/output-spool'
import { openDb } from '../storage/db'
import { Rooms, sqliteDocStore } from '../sync/rooms'
import { DataActivity } from './activity'
import { restoreBackup, backupManifest } from './backup'
import { assertInsideDataDir, atomicJson } from './files'
import { createMaintenanceService, type MaintenanceService } from './service'

// 包装路径检查以便在异步窗口里精确插入编辑，默认透传不影响其他用例。
vi.mock('./files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./files')>()
  return {
    ...actual,
    assertInsideDataDir: vi.fn((dataDir: string, rel: string) =>
      actual.assertInsideDataDir(dataDir, rel),
    ),
  }
})

const DAY = 86_400_000
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'plein-maintenance-'))
  const db = openDb(root)
  const rooms = new Rooms(sqliteDocStore(db))
  const assets = new AssetStore(root, db, 10_000_000)
  await assets.init()
  let now = Date.now()
  const services: MaintenanceService[] = []
  const start = async () => {
    const s = await createMaintenanceService({ db, rooms, assets, dataDir: root, now: () => now })
    services.push(s)
    return s
  }
  cleanup.push(async () => {
    for (const s of services) await s.close()
    rooms.closeAll()
    db.$client.close()
    await rm(root, { recursive: true, force: true })
  })
  const service = await start()
  let seq = 0
  const asset = async (owner = 'local', age = 60) => {
    const item = await assets.ingest(owner, Readable.from([`asset-${seq++}`]), {
      name: '素材',
      mime: 'application/octet-stream',
    })
    db.$client.prepare('UPDATE assets SET created_at=? WHERE id=?').run(now - age * DAY, item.id)
    await utimes(assets.originalPath(item.id), new Date(now - age * DAY), new Date(now - age * DAY))
    return item
  }
  const canvas = (id = `canvas-${seq++}`) => {
    db.$client
      .prepare('INSERT INTO canvases(id,owner_id,title,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(id, 'local', '画布', now, now)
    return createDoc(rooms.get(id).doc, { schedule: () => {} })
  }
  return {
    root,
    db,
    rooms,
    assets,
    service,
    asset,
    canvas,
    start,
    now: () => now,
    advance: (n: number) => {
      now += n
    },
  }
}

describe('本机数据维护', () => {
  it('关闭自动备份也会在保存 7 → 3 时立即删除最旧四份，保留下来的备份可恢复', async () => {
    const f = await fixture()
    const backups = []
    for (let i = 0; i < 7; i++) {
      f.advance(1000)
      backups.push(await f.service.backup())
    }
    const saved = await f.service.settings(
      MaintenanceSettings.parse({ keepBackups: 3, autoBackup: false }),
    )
    expect(saved.backups.map((b) => b.id)).toEqual(
      backups
        .slice(4)
        .reverse()
        .map((b) => b.id),
    )
    expect(backups.slice(0, 4).every((b) => !existsSync(b.path))).toBe(true)
    expect((await f.service.restoreCopy(backups[4]!.id)).missingAssets).toEqual([])
    await f.service.close()
    expect((await (await f.start()).status()).backups).toEqual(saved.backups)
  })

  it('收紧保留份数和继续备份时都保护待恢复来源与恢复前快照', async () => {
    const f = await fixture()
    const source = await f.service.backup()
    f.advance(1000)
    const { preRestoreBackupId } = await f.service.scheduleRestore(source.id)
    const saved = await f.service.settings(MaintenanceSettings.parse({ keepBackups: 1 }))
    expect(saved.backups.map((b) => b.id)).toEqual([preRestoreBackupId, source.id])
    f.advance(1000)
    const fresh = await f.service.backup()
    expect((await f.service.status()).backups.map((b) => b.id)).toEqual([
      fresh.id,
      preRestoreBackupId,
      source.id,
    ])
    await f.service.cancelRestore()
    expect((await f.service.status()).backups.map((b) => b.id)).toEqual([fresh.id])
  })

  it('仅删除选中的备份，整批校验待恢复来源与快照，可清空但不重置调度', async () => {
    const f = await fixture()
    const source = await f.service.backup()
    const old = await f.service.backup()
    const { preRestoreBackupId } = await f.service.scheduleRestore(source.id)
    const fresh = await f.service.backup()
    const next = (await f.service.status()).nextBackupAt
    for (const id of [source.id, preRestoreBackupId]) {
      await expect(f.service.deleteBackups([old.id, id])).rejects.toMatchObject({ code: 'changed' })
      expect(existsSync(old.path)).toBe(true)
    }
    await expect(f.service.deleteBackups([old.id, old.id])).resolves.toEqual({
      deleted: 1,
      bytes: old.bytes,
    })
    expect(existsSync(old.path)).toBe(false)
    await expect(f.service.deleteBackups([fresh.id, old.id])).rejects.toMatchObject({
      code: 'not_found',
    })
    expect((await f.service.restoreCopy(fresh.id)).missingAssets).toEqual([])
    await f.service.cancelRestore()
    await f.service.deleteBackups([source.id, preRestoreBackupId, fresh.id])
    expect(await f.service.status()).toMatchObject({ backups: [], nextBackupAt: next })
    expect((await f.service.space()).backups).toBe(0)
  })

  it('备份目录被替换为链接不能清理外部文件，备份内的链接也不会被跟随', async () => {
    const f = await fixture()
    const backup = await f.service.backup()
    const file = join(f.root, 'sentinel')
    await writeFile(file, '保留')
    await symlink(file, join(backup.path, 'link'))
    const root = join(f.root, 'maintenance', 'backups')
    const moved = join(f.root, 'moved')
    await rename(root, moved)
    await symlink(moved, root)
    await expect(f.service.deleteBackups([backup.id])).rejects.toThrow('符号链接')
    expect(existsSync(backup.path)).toBe(true)
    await rm(root)
    await rename(moved, root)
    await f.service.deleteBackups([backup.id])
    expect(await readFile(file, 'utf8')).toBe('保留')
  })

  it('只解除明确选择的链接，保留目标、未选项和仍有引用的原件，之后仍可备份', async () => {
    const f = await fixture()
    const unused = await f.asset()
    const active = await f.asset()
    const doc = f.canvas()
    createElement(doc, { kind: 'image', assetId: active.id, x: 0, y: 0, w: 10, h: 10 })
    const file = join(f.root, 'outside')
    await writeFile(file, '保留')
    for (const a of [unused, active]) {
      const path = f.assets.originalPath(a.id)
      await rm(path)
      await symlink(file, path)
    }
    await symlink(join(f.root, 'gone'), join(f.root, 'dangling'))
    await symlink(join(f.root, 'assets'), join(f.root, 'folder'))
    const paths = (await f.service.status()).skippedSymlinks
    const plan = await f.service.previewSymlinks(paths.filter((p) => p !== 'folder'))
    expect(plan.protected).toEqual([
      {
        path: `assets/${active.id.slice(0, 2)}/${active.id}`,
        reason: expect.stringContaining('引用'),
      },
    ])
    expect(plan.unusedAssets).toBe(1)
    expect(await f.service.cleanupSymlinks(plan.token)).toEqual({ deleted: 2 })
    await expect(f.service.cleanupSymlinks(plan.token)).rejects.toMatchObject({ code: 'expired' })
    expect(f.assets.get('local', unused.id)).toBeNull()
    expect(f.assets.get('local', active.id)).toBeTruthy()
    expect((await f.service.status()).skippedSymlinks).toEqual([plan.protected[0]!.path, 'folder'])
    expect(await readFile(file, 'utf8')).toBe('保留')
    const backup = await f.service.backup()
    expect(backup.missingAssets).toEqual([active.id])
    expect((await f.service.restoreCopy(backup.id)).missingAssets).toEqual([active.id])
    doc.destroy()
  })

  it('已引用素材可选择同一原件替换链接，错文件和上传途中变化的路径不覆盖', async () => {
    const f = await fixture()
    const asset = await f.asset()
    const doc = f.canvas()
    createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
    const path = f.assets.originalPath(asset.id)
    const relative = `assets/${asset.id.slice(0, 2)}/${asset.id}`
    const target = join(f.root, 'outside')
    const original = await readFile(path)
    await writeFile(target, '目标文件')
    await rm(path)
    await symlink(target, path)
    const status = await f.service.status()
    expect(status.linkedOriginals?.[relative]).toEqual({
      id: asset.id,
      name: asset.name,
      size: original.length,
    })
    const replace = (data: Uint8Array) =>
      f.service.replaceLinkedOriginal(asset.id, new Response(Uint8Array.from(data)).body!)
    await expect(replace(Buffer.alloc(original.length))).rejects.toThrow('不一致')
    await expect(replace(Buffer.alloc(original.length + 1))).rejects.toThrow('大于')
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    expect(await readFile(target, 'utf8')).toBe('目标文件')
    const stage = f.assets.stageUpload.bind(f.assets)
    vi.spyOn(f.assets, 'stageUpload').mockImplementationOnce(async (...args) => {
      const result = await stage(...args)
      await rm(path)
      await writeFile(path, '已手动修复')
      return result
    })
    await expect(replace(original)).rejects.toThrow('链接已变化')
    expect(await readFile(path, 'utf8')).toBe('已手动修复')
    await rm(path)
    await symlink(target, path)
    await replace(original)
    expect(lstatSync(path).isFile()).toBe(true)
    expect(await readFile(path)).toEqual(original)
    expect(await readFile(target, 'utf8')).toBe('目标文件')
    expect(f.assets.get('local', asset.id)).toEqual(expect.objectContaining({ id: asset.id }))
    expect((await f.service.status()).skippedSymlinks).toEqual([])
    const backup = await f.service.backup()
    expect(backup.missingAssets).toEqual([])
    expect((await f.service.restoreCopy(backup.id)).missingAssets).toEqual([])
    await expect(replace(original)).rejects.toThrow('链接已变化')
    doc.destroy()
  })

  it('拒绝越界和未报告路径，预检后父目录、链接身份或普通文件变化时停止整批清理', async () => {
    const f = await fixture()
    const parent = join(f.root, 'assets', 'test')
    await mkdir(parent)
    const path = join(parent, 'link')
    const other = join(f.root, 'other')
    await symlink('gone', other)
    await symlink('gone', path)
    const selected = ['other', 'assets/test/link']
    for (const unsafe of ['../escape', '/tmp', 'maintenance/backups', 'plein.db']) {
      await expect(f.service.previewSymlinks([unsafe])).rejects.toMatchObject({ code: 'invalid' })
    }
    const plan = await f.service.previewSymlinks(selected)
    await rename(parent, join(f.root, 'moved'))
    await symlink(join(f.root, 'moved'), parent)
    await expect(f.service.cleanupSymlinks(plan.token)).rejects.toMatchObject({ code: 'changed' })
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    await rm(parent)
    await rename(join(f.root, 'moved'), parent)
    const second = await f.service.previewSymlinks(selected)
    await rename(path, join(parent, 'previous'))
    await symlink('elsewhere', path)
    await expect(f.service.cleanupSymlinks(second.token)).rejects.toMatchObject({ code: 'changed' })
    const third = await f.service.previewSymlinks(selected)
    await rm(path)
    await writeFile(path, '保留')
    await expect(f.service.cleanupSymlinks(third.token)).rejects.toMatchObject({ code: 'changed' })
    expect(await readFile(path, 'utf8')).toBe('保留')
    expect(lstatSync(other).isSymbolicLink()).toBe(true)
  })

  it('链接预检期间画布有新增引用并落盘，重新读完整引用再给出计划', async () => {
    const f = await fixture()
    const asset = await f.asset()
    const path = f.assets.originalPath(asset.id)
    await rm(path)
    await symlink('gone', path)
    const doc = f.canvas('canvas')
    const paths = (await f.service.status()).skippedSymlinks
    const pending = f.service.previewSymlinks(paths)
    // 预检先等已缓存的链接列表，再读取画布并让出事件循环。
    await Promise.resolve()
    createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
    f.rooms.get('canvas').flush()
    const plan = await pending
    expect(plan.paths).toEqual([])
    expect(plan.protected).toEqual([{ path: paths[0], reason: expect.stringContaining('引用') }])
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    doc.destroy()
  })

  it('链接预检后新增引用、预检过期或素材写入期间均不能执行删除', async () => {
    const f = await fixture()
    const asset = await f.asset()
    const path = f.assets.originalPath(asset.id)
    await rm(path)
    await symlink('gone', path)
    const doc = f.canvas('canvas')
    // 先落盘新画布的初始化写入，避免其 50ms 定时器在预检期间改变版本。待测引用仍在预检之后新增。
    f.rooms.get('canvas').flush()
    const paths = (await f.service.status()).skippedSymlinks
    const first = await f.service.previewSymlinks(paths)
    f.advance(11 * 60_000)
    await expect(f.service.cleanupSymlinks(first.token)).rejects.toMatchObject({ code: 'expired' })
    const second = await f.service.previewSymlinks(paths)
    await f.assets.activity.run(async () => {
      await expect(f.service.cleanupSymlinks(second.token)).rejects.toMatchObject({
        code: 'maintenance_busy',
      })
    })
    const third = await f.service.previewSymlinks(paths)
    createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
    await expect(f.service.cleanupSymlinks(third.token)).rejects.toMatchObject({ code: 'changed' })
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    expect(f.assets.get('local', asset.id)).toBeTruthy()
    doc.destroy()
  })

  it('在线备份包含WAL和未落盘画布，恢复到新目录后数据库和素材均可读取，权限仅本用户', async () => {
    const f = await fixture(),
      asset = await f.asset(),
      doc = f.canvas('canvas')
    createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
    await writeFile(join(f.root, 'providers.json'), '{"private":"local-secret"}', { mode: 0o600 })
    const audit = JSON.stringify([
      {
        id: 'audit',
        at: 1,
        callKey: 'call',
        kind: 'submit_unknown',
        requestId: 'original-request',
      },
    ])
    const calls = JSON.stringify({ call: { state: 'unknown', at: 1, message: 'retained' } })
    f.db.$client
      .prepare(`INSERT INTO jobs(id,owner_id,canvas_id,node_id,node_type,status,created_at,calls,call_history)
      VALUES('audit-job','local','canvas','n','plein/speech','failed',1,?,?)`)
      .run(calls, audit)
    const backup = await f.service.backup()
    expect(statSync(backup.path).mode & 0o777).toBe(0o700)
    expect(statSync(join(backup.path, 'providers.json')).mode & 0o777).toBe(0o600)
    const restored = await f.service.restoreCopy(backup.id)
    const db = new Database(join(restored.path, 'plein.db'), { readonly: true })
    try {
      expect(db.prepare('SELECT * FROM doc_updates').all()).toHaveLength(1)
      expect(db.prepare('SELECT * FROM assets').all()).toHaveLength(1)
      expect(db.prepare('SELECT calls,call_history FROM jobs WHERE id=?').get('audit-job')).toEqual(
        { calls, call_history: audit },
      )
    } finally {
      db.close()
    }
    expect(await readFile(join(restored.path, 'providers.json'), 'utf8')).toContain('local-secret')
    expect(
      createHash('sha256')
        .update(await readFile(join(restored.path, 'assets', asset.id.slice(0, 2), asset.id)))
        .digest('hex'),
    ).toBe(asset.id)
    await expect(restoreBackup(backup.path, restored.path)).rejects.toThrow('已存在')
    doc.destroy()
  })

  it('损坏备份不生成恢复副本，不完整新备份不挤掉旧备份，失败状态可读', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ keepBackups: 1 }))
    const backup = await f.service.backup()
    await writeFile(join(backup.path, 'plein.db'), 'corrupt')
    const dest = join(f.root, 'should-not-exist')
    await expect(restoreBackup(backup.path, dest)).rejects.toThrow('校验失败')
    expect(existsSync(dest)).toBe(false)
    await rm(f.assets.originalPath(asset.id))
    await expect(f.service.backup()).rejects.toThrow('素材文件缺失')
    const state = await f.service.status()
    expect(state.backups.map((b) => b.id)).toEqual([backup.id])
    expect(state.lastError).toContain('素材文件缺失')
  })

  it('定时备份失败保留最后成功备份并在15分钟后重试', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ intervalHours: 1, keepBackups: 1 }))
    const old = await f.service.backup()
    await rm(f.assets.originalPath(asset.id))
    f.advance(3_600_001)
    await f.service.tick()
    const status = await f.service.status()
    expect(status.lastError).toContain('素材文件缺失')
    expect(status.backups.map((b) => b.id)).toEqual([old.id])
    expect(status.nextBackupAt).toBe(f.now() + 15 * 60_000)
  })

  it('损坏清单单独保留，健康备份仍能恢复并按原间隔轮换', async () => {
    const f = await fixture()
    await f.service.settings(MaintenanceSettings.parse({ keepBackups: 2 }))
    const bad = await f.service.backup()
    f.advance(1)
    const good = await f.service.backup()
    await writeFile(join(bad.path, 'manifest.json'), '{损坏')
    expect(await f.service.status()).toMatchObject({
      backups: [good],
      unreadableBackups: [bad.path],
    })
    expect((await f.service.restoreCopy(good.id)).missingAssets).toEqual([])
    await expect(f.service.deleteBackups([bad.id])).rejects.toMatchObject({ code: 'not_found' })
    f.advance(DAY)
    await f.service.tick()
    const status = await f.service.status()
    expect(status.nextBackupAt).toBe(f.now() + DAY)
    expect(status.backups).toHaveLength(2)
    for (let i = 0; i < 2; i++) {
      f.advance(15 * 60_000)
      await f.service.tick()
      expect((await f.service.status()).backups).toEqual(status.backups)
    }
    f.advance(DAY)
    await f.service.tick()
    expect((await f.service.status()).backups).toHaveLength(2)
    expect(await readdir(join(f.root, 'maintenance', 'backups'))).toHaveLength(3)
    expect(await readFile(join(bad.path, 'manifest.json'), 'utf8')).toBe('{损坏')
  })

  it('已发布后轮换失败，15 分钟后只重试轮换，不再生成备份', async () => {
    const f = await fixture()
    await f.service.settings(MaintenanceSettings.parse({ keepBackups: 1 }))
    const old = await f.service.backup()
    const marker = join(f.root, 'maintenance', 'pending-restore.json')
    await writeFile(marker, '{坏登记')
    f.advance(DAY)
    await f.service.tick()
    const { backups, lastError, nextBackupAt } = await f.service.status()
    expect(lastError).toContain('备份清理失败')
    expect(nextBackupAt).toBe(f.now() + DAY)
    expect(backups).toHaveLength(2)
    expect(backups[1]).toEqual(old)
    await rm(marker)
    f.advance(15 * 60_000)
    await f.service.tick()
    expect(await f.service.status()).toMatchObject({
      backups: [backups[0]],
      lastError: null,
      nextBackupAt,
    })
  })

  it('空库连续手动备份时间戳相同也始终保留刚完成的新备份', async () => {
    const f = await fixture()
    await f.service.settings(MaintenanceSettings.parse({ keepBackups: 1 }))
    await f.service.backup()
    const current = await f.service.backup()
    expect((await f.service.status()).backups.map((b) => b.id)).toEqual([current.id])
    expect(existsSync(current.path)).toBe(true)
  })

  it('未重新引用的回收批次到期后才永久清除', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const result = await f.service.cleanup((await f.service.preview()).token)
    f.advance(DAY + 1)
    await f.service.tick()
    expect((await f.service.status()).trash).toHaveLength(0)
    expect(f.assets.get('local', asset.id)).toBeNull()
    expect(existsSync(join(f.root, 'maintenance', 'trash', result.id!))).toBe(false)
  })

  it('字幕unknown任务journal随备份恢复且保护无画布引用的音频', async () => {
    const f = await fixture(),
      asset = await f.asset()
    const path = join(f.root, 'subtitle-recognition', 'recognition.json')
    await mkdir(join(f.root, 'subtitle-recognition'))
    await f.assets.activity.run(async () =>
      atomicJson(path, {
        assetId: asset.id,
        record: {
          state: 'unknown',
          remoteId: 'remote-task',
          trace: { attemptId: 'asr-attempt', requestId: 'asr-request' },
        },
        audit: [
          {
            id: 'asr-event',
            at: 1,
            callKey: 'k',
            kind: 'submit_started',
            requestId: 'asr-request',
          },
        ],
        history: [
          {
            record: {
              state: 'unknown',
              at: 1,
              message: 'retained',
              trace: { attemptId: 'old-asr', requestId: 'old-asr-request' },
            },
            at: 2,
            action: 'confirmed_not_accepted',
          },
        ],
      }),
    )
    expect((await f.service.preview()).assets).toBe(0)
    const backup = await f.service.backup(),
      copy = await f.service.restoreCopy(backup.id)
    expect(
      await readFile(join(copy.path, 'subtitle-recognition', 'recognition.json'), 'utf8'),
    ).toContain('remote-task')
    const restored = JSON.parse(
      await readFile(join(copy.path, 'subtitle-recognition', 'recognition.json'), 'utf8'),
    )
    expect(restored.audit[0].requestId).toBe('asr-request')
    expect(restored.history[0].record.trace.requestId).toBe('old-asr-request')
  })

  it('平台输出ready随备份恢复、writing缺失事实保留；ready缺失或损坏拒绝不完整备份', async () => {
    const f = await fixture()
    f.canvas('spool-canvas')
    const binding = { ownerId: 'local', jobId: 'spool-run', callKey: 'generate', outputIndex: 0 }
    const bytes = new Uint8Array([1, 2, 3, 4])
    const ref = await f.assets.outputSpool.write(
      f.assets.outputSpool.describe(bytes, binding),
      bytes,
      binding,
    )
    const missing = f.assets.outputSpool.describe(bytes, { ...binding, outputIndex: 1 })
    const calls = {
      generate: {
        state: 'fetched',
        outputs: [
          { type: 'file', spool: ref },
          { type: 'file', spool: missing },
        ],
      },
    }
    f.db.$client
      .prepare(
        'INSERT INTO jobs(id,owner_id,canvas_id,node_id,node_type,status,calls,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        'spool-run',
        'local',
        'spool-canvas',
        'node',
        'plein/speech',
        'failed',
        JSON.stringify(calls),
        f.now(),
      )
    const backup = await f.service.backup(),
      copy = await f.service.restoreCopy(backup.id)
    expect(await readFile(join(copy.path, 'job-outputs', ref.id))).toEqual(Buffer.from(bytes))
    const copiedDb = openDb(copy.path)
    const restoredAssets = new AssetStore(copy.path, copiedDb, 10_000_000)
    try {
      await restoredAssets.init()
      const stream = await restoredAssets.outputSpool.read(ref, binding)
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes))
    } finally {
      copiedDb.$client.close()
    }
    await writeFile(join(f.root, 'job-outputs', ref.id), new Uint8Array([9, 9, 9, 9]))
    await expect(f.service.backup()).rejects.toThrow('暂存校验失败')
    await rm(join(f.root, 'job-outputs', ref.id))
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('字幕历史record不pin旧spool：只备份当前record且恢复不误报历史缺失', async () => {
    const f = await fixture()
    const binding = {
      ownerId: 'local',
      jobId: 'recognition',
      callKey: 'transcribe',
      outputIndex: 0,
    }
    const bytes = new Uint8Array([1, 2, 3, 4])
    const current = await f.assets.outputSpool.write(
      f.assets.outputSpool.describe(bytes, binding),
      bytes,
      binding,
    )
    const old = await f.assets.outputSpool.write(
      f.assets.outputSpool.describe(bytes, binding),
      bytes,
      binding,
    )
    await atomicJson(join(f.root, 'subtitle-recognition', 'spool-recognition.json'), {
      record: { state: 'fetched', outputs: [{ type: 'file', spool: current }] },
      history: [
        {
          record: { state: 'fetched', outputs: [{ type: 'file', spool: old }] },
          action: 'resubmit',
        },
      ],
    })
    const refs = await storedOutputSpoolRefs(f.db.$client, f.root)
    expect(refs.map((ref) => ref.id)).toEqual([current.id])
    for (const ref of [current, old])
      await utimes(join(f.root, 'job-outputs', ref.id), new Date(0), new Date(0))
    await f.assets.outputSpool.prune(refs)
    expect(existsSync(join(f.root, 'job-outputs', current.id))).toBe(true)
    expect(existsSync(join(f.root, 'job-outputs', old.id))).toBe(false)
    const backup = await f.service.backup(),
      copy = await f.service.restoreCopy(backup.id)
    expect(await readFile(join(copy.path, 'job-outputs', current.id))).toEqual(Buffer.from(bytes))
    expect(existsSync(join(copy.path, 'job-outputs', old.id))).toBe(false)
  })

  it('定时配置跨重启保留到期时间，按间隔执行并只在成功后保留指定份数', async () => {
    const f = await fixture()
    await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ intervalHours: 1, keepBackups: 1 }))
    const due = (await f.service.status()).nextBackupAt
    await f.service.close()
    f.advance(3_600_001)
    const second = await f.start()
    expect((await second.status()).nextBackupAt).toBe(due)
    await second.tick()
    expect((await second.status()).backups).toHaveLength(1)
    f.advance(3_600_001)
    await second.tick()
    const state = await second.status()
    expect(state.backups).toHaveLength(1)
    expect(state.lastBackupAt).toBe(f.now())
  })

  it('保护跨owner共享、画布历史、任务journal、资产库、模板和已删画布的检查点', async () => {
    const f = await fixture(),
      ids: string[] = []
    for (let i = 0; i < 7; i++) ids.push((await f.asset()).id)
    const doc = f.canvas('canvas')
    createElement(doc, { kind: 'image', assetId: ids[0], x: 0, y: 0, w: 10, h: 10 })
    createElement(doc, {
      kind: 'image',
      params: { history: { previous: ids[1] } },
      x: 0,
      y: 0,
      w: 10,
      h: 10,
    })
    f.db.$client
      .prepare(
        'INSERT INTO jobs(id,owner_id,canvas_id,node_id,node_type,status,calls,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        'job',
        'local',
        'canvas',
        'node',
        'core/video',
        'failed',
        JSON.stringify({ result: { assetId: ids[2] } }),
        f.now(),
      )
    f.db.$client
      .prepare(
        'INSERT INTO library_items(id,owner_id,kind,name,data,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        'lib',
        'other-owner',
        'style',
        '样式',
        JSON.stringify({ images: [{ assetId: ids[3] }] }),
        f.now(),
        f.now(),
      )
    f.db.$client
      .prepare('INSERT INTO templates(id,owner_id,title,data,created_at) VALUES(?,?,?,?,?)')
      .run('template', 'local', '模板', JSON.stringify({ assetId: ids[4] }), f.now())
    f.db.$client
      .prepare('INSERT INTO projects(id,owner_id,title,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run('project', 'local', '项目', f.now(), f.now())
    const checkpoint = f.canvas('checkpoint-source')
    createElement(checkpoint, { kind: 'image', assetId: ids[5], x: 0, y: 0, w: 10, h: 10 })
    const state = Y.encodeStateAsUpdate(f.rooms.get('checkpoint-source').doc)
    f.db.$client
      .prepare(
        'INSERT INTO canvas_checkpoints(id,owner_id,project_id,source_canvas_title,name,state,history,created_at,content_hash) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(
        'checkpoint',
        'local',
        'project',
        'deleted',
        '命名检查点',
        Buffer.from(state),
        '[]',
        f.now(),
        'hash',
      )
    checkpoint.destroy()
    f.rooms.drop('checkpoint-source')
    f.db.$client.prepare('DELETE FROM canvases WHERE id=?').run('checkpoint-source')
    const preview = await f.service.preview()
    expect(preview.assets).toBe(1)
    expect(preview.protectedAssets).toBe(6)
    const space = await f.service.space()
    expect(space.unusedAssets).toBe(1)
    expect(space.total).toBe(
      space.database +
        space.originals +
        space.derivatives +
        space.temporary +
        space.backups +
        space.trash +
        space.restored +
        space.other,
    )
    doc.destroy()
  })

  it.each(['space', 'preview'] as const)(
    '%s在缓冲落盘和新引用穿插时重新取得完整快照',
    async (method) => {
      const f = await fixture(),
        existing = await f.asset(),
        added = await f.asset(),
        doc = f.canvas('canvas')
      createElement(doc, { kind: 'image', assetId: existing.id, x: 0, y: 0, w: 10, h: 10 })
      const pending = f.service[method]()
      // scan已读取该画布并让出事件循环：模拟正常的50ms缓冲落盘和并发编辑。
      createElement(doc, { kind: 'image', assetId: added.id, x: 0, y: 0, w: 10, h: 10 })
      f.rooms.get('canvas').flush()
      const result = await pending
      if ('unusedAssets' in result) {
        expect(result.unusedAssets).toBe(0)
        expect(result.referencedAssets).toBe(2)
      } else {
        expect(result.assets).toBe(0)
        expect(result.protectedAssets).toBe(2)
      }
      expect(existsSync(f.assets.originalPath(existing.id))).toBe(true)
      expect(existsSync(f.assets.originalPath(added.id))).toBe(true)
      doc.destroy()
    },
  )

  it.each(['preview', 'space'] as const)(
    '%s 在模板分页让出时允许并行写入，变化后复扫首批引用',
    async (method) => {
      const f = await fixture()
      const asset = await f.asset()
      const db = f.db.$client
      const insert = db.prepare(
        'INSERT INTO templates(id,owner_id,title,data,created_at) VALUES(?,?,?,?,?)',
      )
      db.transaction(() => {
        for (let i = 0; i < 501; i++) insert.run(String(i), 'local', '模板', '{}', i)
      })()
      let armed = false,
        written = false
      let writeError: unknown
      // 读到第一页时安排下一轮事件循环写回同一张表。此时仍有四百多行未扫描。
      db.function('observe_scan', { deterministic: true }, (id) => {
        if (armed && id === '0') {
          armed = false
          setImmediate(() => {
            try {
              db.prepare("UPDATE templates SET data=? WHERE id='0'").run(
                JSON.stringify({ assetId: asset.id }),
              )
              written = true
            } catch (error) {
              writeError = error
            }
          })
        }
        return 1
      })
      db.exec(
        'ALTER TABLE templates ADD COLUMN observed INTEGER GENERATED ALWAYS AS (observe_scan(id)) VIRTUAL',
      )
      armed = true
      const result = await f.service[method]()
      expect(writeError).toBeUndefined()
      expect(written).toBe(true)
      expect('unusedAssets' in result ? result.unusedAssets : result.assets).toBe(0)
    },
  )

  it('持续写入时空间扫描有界退出，不发放不一致的清理预检', async () => {
    const f = await fixture(),
      asset = await f.asset(),
      doc = f.canvas('canvas')
    const pending = f.service.preview()
    let writes = 0
    let timer: NodeJS.Immediate
    const write = () => {
      f.db.$client.prepare('UPDATE canvases SET updated_at=updated_at+1 WHERE id=?').run('canvas')
      writes++
      timer = setImmediate(write)
    }
    timer = setImmediate(write)
    try {
      await expect(pending).rejects.toMatchObject({ code: 'changed' })
      expect(writes).toBeGreaterThan(0)
      // 写入次数只反映扫描期间过了多少轮事件循环，满载跑覆盖率时会多一些；无界重试会一直写到超时
      expect(writes).toBeLessThan(1000)
      expect(existsSync(f.assets.originalPath(asset.id))).toBe(true)
    } finally {
      clearImmediate(timer)
      doc.destroy()
    }
  })

  it('预检后增加未落盘引用、即使删除集变化也拒绝执行，token不能复用', async () => {
    const f = await fixture(),
      asset = await f.asset(),
      doc = f.canvas()
    const preview = await f.service.preview()
    createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
    await expect(f.service.cleanup(preview.token)).rejects.toMatchObject({ code: 'changed' })
    expect(existsSync(f.assets.originalPath(asset.id))).toBe(true)
    await expect(f.service.cleanup(preview.token)).rejects.toMatchObject({ code: 'expired' })
    doc.destroy()
  })

  it('最近上传和最近改过的文件不清理，回收后可恢复全部owner元数据与衍生物', async () => {
    const f = await fixture(),
      old = await f.asset(),
      recent = await f.asset('local', 1)
    const oldMeta = f.assets.get('local', old.id)!
    f.assets.insert(f.db, 'other', oldMeta)
    f.db.$client
      .prepare('UPDATE assets SET created_at=? WHERE id=?')
      .run(f.now() - 60 * DAY, old.id)
    const variant = f.assets.variantPath(old.id, 'poster')
    await writeFile(variant, 'poster')
    await utimes(variant, new Date(f.now() - 60 * DAY), new Date(f.now() - 60 * DAY))
    const preview = await f.service.preview()
    expect(preview.assets).toBe(1)
    const result = await f.service.cleanup(preview.token)
    expect(result.assets).toBe(1)
    expect(existsSync(f.assets.originalPath(old.id))).toBe(false)
    expect(f.assets.get('local', old.id)).toBeNull()
    expect(existsSync(f.assets.originalPath(recent.id))).toBe(true)
    await f.service.restoreTrash(result.id!)
    expect(await readFile(variant, 'utf8')).toBe('poster')
    expect(f.assets.get('local', old.id)).toBeTruthy()
    expect(f.assets.get('other', old.id)).toBeTruthy()
    expect((await f.service.status()).trash).toHaveLength(0)
  })

  it('文件在预检后变化时回滚，不移除已有素材', async () => {
    const f = await fixture(),
      asset = await f.asset()
    const preview = await f.service.preview()
    await writeFile(f.assets.originalPath(asset.id), 'changed')
    await expect(f.service.cleanup(preview.token)).rejects.toMatchObject({ code: 'changed' })
    expect(f.assets.get('local', asset.id)).toBeTruthy()
    expect(existsSync(f.assets.originalPath(asset.id))).toBe(true)
  })

  it('最后一件原件消失时独立恢复其他素材和元数据，残项不会阻断重启或被过期清除', async () => {
    const f = await fixture()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const ids = [(await f.asset()).id, (await f.asset()).id].sort()
    const first = ids[0]!,
      missing = ids[1]!
    f.db.$client.prepare('UPDATE assets SET removed_at=123 WHERE id=?').run(first)
    const removed = () =>
      f.db.$client.prepare('SELECT removed_at FROM assets WHERE id=?').pluck().get(first)
    const path = f.assets.originalPath(missing)
    const bytes = await readFile(path)
    const plan = await f.service.preview()
    await rm(path)
    await expect(f.service.cleanup(plan.token)).rejects.toThrow('缺少文件')
    expect(existsSync(f.assets.originalPath(first))).toBe(true)
    expect(f.assets.get('local', first)).toBeTruthy()
    expect(removed()).toBe(123)
    await f.service.close()
    const second = await f.start()
    const pending = (await second.status()).trash
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ assets: 1, recoveryError: expect.stringContaining(missing) })
    f.advance(2 * DAY)
    await second.tick()
    expect((await second.status()).trash).toEqual(pending)
    await writeFile(path, bytes)
    await second.restoreTrash(pending[0]!.id)
    expect((await second.status()).trash).toEqual([])
    expect(removed()).toBe(123)
  })

  it('回收后恢复保留视频轨时长和媒体列表移除时间，旧清单未记录时按空值读入', async () => {
    const f = await fixture()
    const { id } = await f.asset()
    f.db.$client
      .prepare(
        "UPDATE assets SET kind='video',duration=12,video_duration=5,removed_at=123 WHERE id=?",
      )
      .run(id)
    for (const legacy of [false, true]) {
      const batch = (await f.service.cleanup((await f.service.preview()).token)).id!
      if (legacy) {
        const path = join(f.root, 'maintenance', 'trash', batch, 'manifest.json')
        const manifest = JSON.parse(await readFile(path, 'utf8'))
        delete manifest.items[0].rows[0].removed_at
        delete manifest.items[0].rows[0].video_duration
        await atomicJson(path, manifest)
      }
      await f.service.restoreTrash(batch)
      expect(f.db.$client.prepare('SELECT removed_at FROM assets WHERE id=?').pluck().get(id)).toBe(
        legacy ? null : 123,
      )
      expect(f.assets.get('local', id)).toMatchObject({
        duration: 12,
        videoDuration: legacy ? undefined : 5,
      })
    }
  })

  it('回收后同一视频已重新入库时只补缺失的轨道时长，保留现有名称、用途和移除状态', async () => {
    const f = await fixture()
    const asset = await f.asset()
    f.db.$client
      .prepare("UPDATE assets SET kind='video',duration=12,video_duration=5 WHERE id=?")
      .run(asset.id)
    const batch = (await f.service.cleanup((await f.service.preview()).token)).id!
    f.assets.insert(f.db, 'local', { ...asset, kind: 'video', name: '重新入库.mp4', duration: 12 })
    f.db.$client.prepare('UPDATE assets SET removed_at=123 WHERE id=?').run(asset.id)
    await f.service.restoreTrash(batch)
    expect(
      f.db.$client
        .prepare('SELECT name,scope,removed_at,video_duration FROM assets WHERE id=?')
        .get(asset.id),
    ).toEqual({
      name: '重新入库.mp4',
      scope: 'media',
      removed_at: 123,
      video_duration: 5,
    })
  })

  it('备份和清理不与正在写入的素材或导入竞争，exclusive期间新写入等待', async () => {
    const f = await fixture()
    await f.asset()
    let unblock!: () => void
    const activity = f.assets.activity.run(
      () =>
        new Promise<void>((resolve) => {
          unblock = resolve
        }),
    )
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'maintenance_busy' })
    await expect(f.service.preview()).rejects.toMatchObject({ code: 'maintenance_busy' })
    unblock()
    await activity
    const gate = new DataActivity()
    let release!: () => void
    const exclusive = gate.exclusive(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    let entered = false
    const write = gate.run(async () => {
      entered = true
      await gate.run(async () => {})
    })
    expect(entered).toBe(false)
    release()
    await exclusive
    await write
    expect(entered).toBe(true)
  })

  it('到期回收前重新检查新引用：引用中的素材恢复，其他素材永久清除', async () => {
    const f = await fixture(),
      keep = await f.asset(),
      remove = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const result = await f.service.cleanup((await f.service.preview()).token)
    const doc = f.canvas()
    createElement(doc, { kind: 'image', assetId: keep.id, x: 0, y: 0, w: 10, h: 10 })
    // 本例检查稳定引用的恢复；先落盘，避免 50ms 缓冲写入使扫描按设计中止。
    for (const id of f.rooms.loaded()) f.rooms.get(id).flush()
    f.advance(DAY + 1)
    await f.service.tick()
    // 批次里任一素材被新引用，整批恢复，宁可多留不误删。
    expect(f.assets.get('local', keep.id)).toBeTruthy()
    expect(f.assets.get('local', remove.id)).toBeTruthy()
    expect(existsSync(join(f.root, 'maintenance', 'trash', result.id!))).toBe(false)
    doc.destroy()
  })

  it('到期扫描遇到并发写入时保留回收站，下次稳定维护恢复新引用', async () => {
    const f = await fixture(),
      keep = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const result = await f.service.cleanup((await f.service.preview()).token)
    const doc = f.canvas('canvas')
    createElement(doc, { kind: 'image', assetId: keep.id, x: 0, y: 0, w: 10, h: 10 })
    f.rooms.get('canvas').flush()
    f.advance(DAY + 1)
    let timer: NodeJS.Immediate
    const write = () => {
      f.db.$client.prepare('UPDATE canvases SET updated_at=updated_at+1 WHERE id=?').run('canvas')
      timer = setImmediate(write)
    }
    timer = setImmediate(write)
    try {
      await f.service.tick()
      expect((await f.service.status()).lastError).toContain('数据已变化')
      expect(existsSync(join(f.root, 'maintenance', 'trash', result.id!))).toBe(true)
    } finally {
      clearImmediate(timer)
    }
    await f.service.tick()
    expect(f.assets.get('local', keep.id)).toBeTruthy()
    expect(existsSync(f.assets.originalPath(keep.id))).toBe(true)
    doc.destroy()
  })

  it('过期token仍拒绝执行；符号链接不再停止维护，跳过后上报且不跟随目录外文件', async () => {
    const f = await fixture(),
      asset = await f.asset('local', 1)
    const preview = await f.service.preview()
    f.advance(11 * 60_000)
    await expect(f.service.cleanup(preview.token)).rejects.toMatchObject({ code: 'expired' })
    // 悬空链接：一旦被跟随就会因 ENOENT 而失败。
    await symlink(join(f.root, 'gone'), join(f.root, 'assets', 'external'))
    const status = await f.service.status()
    expect(status.skippedSymlinks).toEqual(['assets/external'])
    // 统计和预检照常完成：只算真实文件，链接与目标都不参与。
    const space = await f.service.space()
    expect(space.originals).toBe(statSync(f.assets.originalPath(asset.id)).size)
    expect((await f.service.preview()).assets).toBe(0)
  })

  it('备份跳过符号链接：不打包链接与目标，路径记入清单；恢复包内出现链接仍拒绝', async () => {
    const f = await fixture()
    await f.asset()
    await symlink('/private/tmp', join(f.root, 'assets', 'external'))
    await symlink('/private/tmp', join(f.root, 'secret.json'))
    const backup = await f.service.backup()
    expect(backup.skippedSymlinks).toEqual(['assets/external', 'secret.json'])
    const manifest = await backupManifest(backup.path)
    expect(manifest.skippedSymlinks).toEqual(['assets/external', 'secret.json'])
    expect(manifest.files.some((file) => file.path.includes('external'))).toBe(false)
    expect(existsSync(join(backup.path, 'secret.json'))).toBe(false)
    // 备份包里出现符号链接时恢复仍然拒绝，安全检查保持不变。
    await rm(join(backup.path, 'plein.db'))
    await symlink('/private/tmp', join(backup.path, 'plein.db'))
    const dest = join(f.root, 'restore-should-fail')
    await expect(restoreBackup(backup.path, dest)).rejects.toThrow('符号链接')
    expect(existsSync(dest)).toBe(false)
  })

  it('assets 整个目录是链接时不跟随：预检和清理都不碰链接目标里的文件', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false }))
    // 常见外置盘做法：真实 assets 挪到 dataDir 外，原位置换成链接。
    const external = await mkdtemp(join(tmpdir(), 'plein-external-'))
    cleanup.push(async () => rm(external, { recursive: true, force: true }))
    const assetsDir = join(f.root, 'assets')
    await rename(assetsDir, join(external, 'assets'))
    await symlink(join(external, 'assets'), assetsDir)
    const target = join(external, 'assets', asset.id.slice(0, 2), asset.id)
    const preview = await f.service.preview()
    expect(preview.assets).toBe(0)
    expect((await f.service.cleanup(preview.token)).assets).toBe(0)
    // 目标文件留在原地，链接本身也保留
    expect(existsSync(target)).toBe(true)
    expect(existsSync(assetsDir)).toBe(true)
    expect((await f.service.status()).skippedSymlinks).toContain('assets')
  })

  it('数据库素材原文件是链接时备份跳过并登记缺失，恢复放行；未登记的缺失仍拒绝', async () => {
    const f = await fixture(),
      linked = await f.asset(),
      kept = await f.asset()
    const original = f.assets.originalPath(linked.id)
    await rm(original)
    await symlink('/private/tmp', original)
    const backup = await f.service.backup()
    expect(backup.missingAssets).toEqual([linked.id])
    expect(backup.skippedSymlinks).toContain(`assets/${linked.id.slice(0, 2)}/${linked.id}`)
    // 已登记的缺失允许恢复，并在结果里提示
    const copy = await f.service.restoreCopy(backup.id)
    expect(copy.missingAssets).toEqual([linked.id])
    // 未登记的缺失仍然拒绝：清单里抹掉一个正常素材（旧版备份的不一致事实）
    const manifest = JSON.parse(await readFile(join(backup.path, 'manifest.json'), 'utf8')) as {
      files: Array<{ path: string }>
    }
    manifest.files = manifest.files.filter(
      (file) => file.path !== `assets/${kept.id.slice(0, 2)}/${kept.id}`,
    )
    await atomicJson(join(backup.path, 'manifest.json'), manifest)
    const dest = join(f.root, 'restore-should-fail')
    await expect(restoreBackup(backup.path, dest)).rejects.toThrow('备份缺少数据库引用的素材')
    expect(existsSync(dest)).toBe(false)
  })

  it('平台输出暂存文件是链接时跳过并记录，备份与恢复照常完成', async () => {
    const f = await fixture()
    f.canvas('spool-canvas')
    const binding = { ownerId: 'local', jobId: 'spool-link', callKey: 'generate', outputIndex: 0 }
    const bytes = new Uint8Array([1, 2, 3])
    const ref = await f.assets.outputSpool.write(
      f.assets.outputSpool.describe(bytes, binding),
      bytes,
      binding,
    )
    f.db.$client
      .prepare(
        'INSERT INTO jobs(id,owner_id,canvas_id,node_id,node_type,status,calls,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        'spool-link',
        'local',
        'spool-canvas',
        'node',
        'plein/speech',
        'failed',
        JSON.stringify({ generate: { state: 'fetched', outputs: [{ type: 'file', spool: ref }] } }),
        f.now(),
      )
    await rm(join(f.root, 'job-outputs', ref.id))
    await symlink('/private/tmp', join(f.root, 'job-outputs', ref.id))
    const backup = await f.service.backup()
    expect(backup.skippedSymlinks).toContain(`job-outputs/${ref.id}`)
    const copy = await f.service.restoreCopy(backup.id)
    expect(copy.missingAssets).toEqual([])
  })

  // chmod 000 对 root 无效，跳过；参考 plugins/process.test.ts 的权限环境判断。
  const CAN_DENY =
    process.allowedNodeEnvironmentFlags.has('--permission') ||
    process.allowedNodeEnvironmentFlags.has('--experimental-permission') ||
    (typeof process.getuid === 'function' && process.getuid() !== 0)

  it.skipIf(!CAN_DENY)('不可读目录跳过并记入诊断，状态与空间统计不受影响', async () => {
    const f = await fixture(),
      asset = await f.asset()
    const locked = join(f.root, 'locked')
    await mkdir(locked)
    await writeFile(join(locked, 'x'), 'x')
    await chmod(locked, 0o000)
    try {
      const status = await f.service.status()
      expect(status.unreadableDirs).toEqual(['locked'])
      expect(status.skippedSymlinks).toEqual([])
      expect((await f.service.space()).originals).toBe(
        statSync(f.assets.originalPath(asset.id)).size,
      )
    } finally {
      await chmod(locked, 0o700)
    }
  })

  it('符号链接上报缓存 60 秒，维护操作后立即刷新', async () => {
    const f = await fixture()
    await f.asset()
    expect((await f.service.status()).skippedSymlinks).toEqual([])
    await symlink('/private/tmp', join(f.root, 'assets', 'late'))
    // 缓存期内状态不变
    expect((await f.service.status()).skippedSymlinks).toEqual([])
    // 备份等维护操作让缓存失效，立刻看到新链接；结果排序稳定
    await f.service.backup()
    expect((await f.service.status()).skippedSymlinks).toEqual(['assets/late'])
    await symlink('/private/tmp', join(f.root, 'assets', 'earlier'))
    await symlink('/private/tmp', join(f.root, 'assets', 'also'))
    expect((await f.service.status()).skippedSymlinks).toEqual(['assets/late'])
    f.advance(60_001)
    expect((await f.service.status()).skippedSymlinks).toEqual([
      'assets/also',
      'assets/earlier',
      'assets/late',
    ])
  })

  it('预检后 assets 被换成链接时清理拒绝，不搬走目录外的文件', async () => {
    const f = await fixture(),
      asset = await f.asset()
    const preview = await f.service.preview()
    // 预检之后、清理之前，assets 整目录被换成指向外部的链接。
    const external = await mkdtemp(join(tmpdir(), 'plein-external-'))
    cleanup.push(async () => rm(external, { recursive: true, force: true }))
    const assetsDir = join(f.root, 'assets')
    await rename(assetsDir, join(external, 'assets'))
    await symlink(join(external, 'assets'), assetsDir)
    // 末级 lstat 会穿过链接看到普通文件，必须在移动前逐层拒绝。
    await expect(f.service.cleanup(preview.token)).rejects.toThrow('符号链接')
    expect(existsSync(join(external, 'assets', asset.id.slice(0, 2), asset.id))).toBe(true)
  })

  it('清理后 assets 被换成链接时恢复回收站拒绝，文件不落目录外也不丢失', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const result = await f.service.cleanup((await f.service.preview()).token)
    const external = await mkdtemp(join(tmpdir(), 'plein-external-'))
    cleanup.push(async () => rm(external, { recursive: true, force: true }))
    const assetsDir = join(f.root, 'assets')
    await rename(assetsDir, join(external, 'assets'))
    await symlink(join(external, 'assets'), assetsDir)
    // 恢复必须在 mkdir 之前拒绝，否则目录里已经落了文件。
    await expect(f.service.restoreTrash(result.id!)).rejects.toThrow('符号链接')
    expect(existsSync(join(external, 'assets', asset.id.slice(0, 2), asset.id))).toBe(false)
    // 回收站里的文件仍在：清单停在 pending，链接修复后重启即可恢复。
    expect(
      existsSync(
        join(f.root, 'maintenance', 'trash', result.id!, 'assets', asset.id.slice(0, 2), asset.id),
      ),
    ).toBe(true)
  })

  it('到期清除前发现回收站路径穿过链接时拒绝删除', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const result = await f.service.cleanup((await f.service.preview()).token)
    const external = await mkdtemp(join(tmpdir(), 'plein-external-'))
    cleanup.push(async () => rm(external, { recursive: true, force: true }))
    // maintenance 整目录换成链接：清单仍然可见，但删除路径穿过了链接。
    const maintenanceDir = join(f.root, 'maintenance')
    await rename(maintenanceDir, join(external, 'maintenance'))
    await symlink(join(external, 'maintenance'), maintenanceDir)
    f.advance(DAY + 1)
    await f.service.tick()
    expect((await f.service.status()).lastError).toContain('符号链接')
    // 链接目标里的文件没有被删，链接本身也在。
    expect(
      existsSync(
        join(
          external,
          'maintenance',
          'trash',
          result.id!,
          'assets',
          asset.id.slice(0, 2),
          asset.id,
        ),
      ),
    ).toBe(true)
    expect(existsSync(maintenanceDir)).toBe(true)
  })

  it('字幕目录不可读时清理中止并提示，备份失败且不生成', async () => {
    const f = await fixture(),
      asset = await f.asset()
    // 素材仅由字幕 journal 里的 unknown 任务引用；目录不可读时若静默跳过，
    // 引用扫描会误判未使用并把素材清掉（codex 复现场景）。
    const dir = join(f.root, 'subtitle-recognition')
    await mkdir(dir)
    await atomicJson(join(dir, 'recognition.json'), {
      assetId: asset.id,
      record: { state: 'unknown', remoteId: 'remote', trace: {}, audit: [], history: [] },
    })
    await chmod(dir, 0o000)
    try {
      await expect(f.service.preview()).rejects.toThrow('不可读的子目录')
      await expect(f.service.preview()).rejects.toThrow('subtitle-recognition')
      const backupsBefore = (await f.service.status()).backups.length
      await expect(f.service.backup()).rejects.toThrow('不可读的子目录')
      expect((await f.service.status()).backups.length).toBe(backupsBefore)
    } finally {
      await chmod(dir, 0o700)
    }
    // 权限恢复后照常：journal 引用被保护，备份成功（lastError 保留上次失败记录）
    expect((await f.service.preview()).assets).toBe(0)
    await f.service.backup()
  })

  it('assets 分片目录是链接时备份登记缺失，不访问链接目标', async () => {
    const f = await fixture(),
      asset = await f.asset()
    // 分片目录整个换成悬空链接：跟随访问必然 ENOENT，只能靠已收集的链接路径判断。
    const shard = join(f.root, 'assets', asset.id.slice(0, 2))
    await rm(shard, { recursive: true })
    await symlink(join(f.root, 'gone-shard'), shard)
    const backup = await f.service.backup()
    expect(backup.skippedSymlinks).toEqual([`assets/${asset.id.slice(0, 2)}`])
    expect(backup.missingAssets).toEqual([asset.id])
    const copy = await f.service.restoreCopy(backup.id)
    expect(copy.missingAssets).toEqual([asset.id])
  })

  it('plugins 的子项与根级链接跳过路径都不重复前缀', async () => {
    const f = await fixture()
    await f.asset()
    await mkdir(join(f.root, 'plugins'))
    await symlink('/private/tmp', join(f.root, 'plugins', 'external'))
    const first = await f.service.backup()
    // symlinksIn 返回的路径已带目录前缀，不得二次拼接
    expect(first.skippedSymlinks).toContain('plugins/external')
    expect(first.skippedSymlinks.filter((path) => path.startsWith('plugins'))).toEqual([
      'plugins/external',
    ])
    // 整个 plugins 目录换成链接时记录根路径本身
    await rm(join(f.root, 'plugins'), { recursive: true })
    await symlink('/private/tmp', join(f.root, 'plugins'))
    const second = await f.service.backup()
    expect(second.skippedSymlinks.filter((path) => path.startsWith('plugins'))).toEqual(['plugins'])
  })

  it('清理的路径检查期间新增引用时拒绝执行，素材原文件保留', async () => {
    const f = await fixture(),
      asset = await f.asset(),
      doc = f.canvas()
    const preview = await f.service.preview()
    const { assertInsideDataDir: realAssert } =
      await vi.importActual<typeof import('./files')>('./files')
    // 模拟竞态：revision 复核之后的异步路径检查让出事件循环期间，
    // 恰好新增了指向待清理素材的画布引用。
    vi.mocked(assertInsideDataDir).mockImplementationOnce(async (dataDir, rel) => {
      createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
      return realAssert(dataDir, rel)
    })
    await expect(f.service.cleanup(preview.token)).rejects.toMatchObject({ code: 'changed' })
    // 素材原文件与登记都保留，检查期间的变化不被吸收进 plan.revision
    expect(existsSync(f.assets.originalPath(asset.id))).toBe(true)
    expect(f.assets.get('local', asset.id)).toBeTruthy()
    await expect(f.service.cleanup(preview.token)).rejects.toMatchObject({ code: 'expired' })
    doc.destroy()
  })

  it('maintenance 或 trash 被换成链接时恢复回收站被拒绝，外部文件不动', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const result = await f.service.cleanup((await f.service.preview()).token)
    const external = await mkdtemp(join(tmpdir(), 'plein-external-'))
    cleanup.push(async () => rm(external, { recursive: true, force: true }))
    const assetFile = join('assets', asset.id.slice(0, 2), asset.id)

    // maintenance 整目录换成链接：清单状态不得经链接改写，恢复必须拒绝
    const maintenanceDir = join(f.root, 'maintenance')
    await rename(maintenanceDir, join(external, 'maintenance'))
    await symlink(join(external, 'maintenance'), maintenanceDir)
    await expect(f.service.restoreTrash(result.id!)).rejects.toThrow('符号链接')
    const manifest = JSON.parse(
      await readFile(join(external, 'maintenance', 'trash', result.id!, 'manifest.json'), 'utf8'),
    ) as { state: string }
    expect(manifest.state).toBe('ready')
    expect(existsSync(join(external, 'maintenance', 'trash', result.id!, assetFile))).toBe(true)

    // 还原后再把 trash 层换成链接：源路径同样要从 dataDir 起逐层检查
    await rm(maintenanceDir)
    await rename(join(external, 'maintenance'), maintenanceDir)
    const trashDir = join(f.root, 'maintenance', 'trash')
    await rename(trashDir, join(external, 'trash'))
    await symlink(join(external, 'trash'), trashDir)
    await expect(f.service.restoreTrash(result.id!)).rejects.toThrow('符号链接')
    expect(existsSync(join(external, 'trash', result.id!, assetFile))).toBe(true)
  })

  it('maintenance 被换成链接时清理在建立回收站目录前拒绝，目录外无写入', async () => {
    const f = await fixture()
    await f.asset()
    const preview = await f.service.preview()
    const external = await mkdtemp(join(tmpdir(), 'plein-external-'))
    cleanup.push(async () => rm(external, { recursive: true, force: true }))
    const maintenanceDir = join(f.root, 'maintenance')
    await rename(maintenanceDir, join(external, 'maintenance'))
    await symlink(join(external, 'maintenance'), maintenanceDir)
    // 回收站目录与清单写入之前就要拒绝，否则 mkdir 已经穿到目录外
    await expect(f.service.cleanup(preview.token)).rejects.toThrow('符号链接')
    // 链接目标里的回收站目录没有新增批次
    expect(readdirSync(join(external, 'maintenance', 'trash'))).toEqual([])
  })

  it('job-outputs 根目录是链接时登记跳过整个子树，备份与恢复照常', async () => {
    const f = await fixture()
    f.canvas('spool-canvas')
    const binding = { ownerId: 'local', jobId: 'spool-root', callKey: 'generate', outputIndex: 0 }
    const bytes = new Uint8Array([1, 2, 3])
    const ref = await f.assets.outputSpool.write(
      f.assets.outputSpool.describe(bytes, binding),
      bytes,
      binding,
    )
    f.db.$client
      .prepare(
        'INSERT INTO jobs(id,owner_id,canvas_id,node_id,node_type,status,calls,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        'spool-root',
        'local',
        'spool-canvas',
        'node',
        'plein/speech',
        'failed',
        JSON.stringify({ generate: { state: 'fetched', outputs: [{ type: 'file', spool: ref }] } }),
        f.now(),
      )
    // 整个暂存目录换成指向外部的链接
    const external = await mkdtemp(join(tmpdir(), 'plein-external-'))
    cleanup.push(async () => rm(external, { recursive: true, force: true }))
    const outputsDir = join(f.root, 'job-outputs')
    await rename(outputsDir, join(external, 'job-outputs'))
    await symlink(join(external, 'job-outputs'), outputsDir)
    const backup = await f.service.backup()
    expect(backup.skippedSymlinks).toContain('job-outputs')
    const manifest = await backupManifest(backup.path)
    // 不访问链接目标里的文件：清单里没有任何 job-outputs 条目
    expect(manifest.files.some((file) => file.path.startsWith('job-outputs'))).toBe(false)
    const copy = await f.service.restoreCopy(backup.id)
    expect(copy.missingAssets).toEqual([])
    expect(existsSync(join(copy.path, 'job-outputs'))).toBe(false)
  })

  it('到期删除的路径检查期间新增引用时中止，批次保留待下次恢复', async () => {
    const f = await fixture(),
      asset = await f.asset()
    await f.service.settings(MaintenanceSettings.parse({ autoBackup: false, trashDays: 1 }))
    const result = await f.service.cleanup((await f.service.preview()).token)
    const doc = f.canvas('canvas')
    const { assertInsideDataDir: realAssert } =
      await vi.importActual<typeof import('./files')>('./files')
    // 模拟竞态：到期删除的异步路径检查窗口里，恰好新增指向批次内素材的画布引用
    vi.mocked(assertInsideDataDir).mockImplementationOnce(async (dataDir, rel) => {
      if (rel.startsWith('maintenance/trash/'))
        createElement(doc, { kind: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 })
      return realAssert(dataDir, rel)
    })
    f.advance(DAY + 1)
    await f.service.tick()
    // 同步复核拦下删除：批次保留，素材既没被永久删除也没被恢复
    expect(existsSync(join(f.root, 'maintenance', 'trash', result.id!))).toBe(true)
    expect(f.assets.get('local', asset.id)).toBeNull()
    expect((await f.service.status()).lastError).toContain('数据已变化')
    // 下次稳定维护重新扫描：引用中的素材恢复
    f.rooms.get('canvas').flush()
    await f.service.tick()
    expect(f.assets.get('local', asset.id)).toBeTruthy()
    expect(existsSync(f.assets.originalPath(asset.id))).toBe(true)
    expect(existsSync(join(f.root, 'maintenance', 'trash', result.id!))).toBe(false)
    doc.destroy()
  })

  it('未完成的回收清单在重启时自动恢复，保留文件和登记信息', async () => {
    const f = await fixture(),
      asset = await f.asset()
    const result = await f.service.cleanup((await f.service.preview()).token)
    const manifest = join(f.root, 'maintenance', 'trash', result.id!, 'manifest.json')
    const trash = JSON.parse(await readFile(manifest, 'utf8')) as { state: string }
    trash.state = 'pending'
    await atomicJson(manifest, trash)
    await f.service.close()
    const second = await f.start()
    expect(f.assets.get('local', asset.id)).toBeTruthy()
    expect(existsSync(f.assets.originalPath(asset.id))).toBe(true)
    expect((await second.status()).trash).toHaveLength(0)
  })
})
