import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createDoc, createElement } from '@plein/doc'
import { projectDirectoryUrl, type ProjectPackageManifest } from '@plein/protocol'
import { DESKTOP_COOKIE } from '@plein/protocol/local-server'
import { solidPng } from '@plein/providers/testing'
import { zipSync } from 'fflate'
import { expect, it } from 'vite-plus/test'
import * as Y from 'yjs'
import {
  insertCanvas,
  insertProjectWithCanvas,
  listCanvases,
  updateProjectTitle,
} from '../storage/canvases'
import { bootServer, request, tempDir, until } from '../testing'

async function setup() {
  const root = await realpath(tempDir())
  const config = { importRoots: [root] }
  const context = await bootServer({ config })
  const { server } = context
  const a = insertProjectWithCanvas(server.db, 'local', '项目 A')
  const b = insertProjectWithCanvas(server.db, 'local', '项目 B')
  const path = join(root, '示例')
  await mkdir(path)
  const set = (id: string, dir = path) =>
    request(server, projectDirectoryUrl(id), {
      method: 'PUT',
      body: JSON.stringify({ path: dir }),
    })
  const child = (...names: string[]) => join(path, 'Plein', ...names)
  const manifest = () =>
    JSON.parse(readFileSync(child('manifest.json'), 'utf8')) as ProjectPackageManifest
  return { ...context, a, b, path, root, child, set, manifest, config }
}

it('一个项目包含多张画布、检查点和去重原件，目录压缩后可导入，不暴露本机路径', async () => {
  const { server, a, b, set, child, manifest, path } = await setup()
  const first = listCanvases(server.db, 'local', a)[0]!.id
  const second = insertCanvas(server.db, 'local', a, '另一张')
  const png = solidPng(20, 16, [45, 60, 80])
  const asset = await server.assets.ingest('local', Readable.from([png]), {
    name: '原图.png',
    mime: 'image/png',
  })
  for (const id of [first, second]) {
    const doc = createDoc(server.rooms.get(id).doc, { schedule: () => {} })
    createElement(doc, { kind: 'image', x: 0, y: 0, w: 20, h: 16, assetId: asset.id })
    doc.destroy()
  }
  await until(() => server.mediaIndex.ready)
  server.checkpoints.create('local', first, {
    name: '首版',
    expectedSnapshot: Buffer.from(
      Y.encodeSnapshot(Y.snapshot(server.rooms.get(first).doc)),
    ).toString('base64'),
  })
  const result = await set(a)
  expect(await result.json()).toMatchObject({ path, error: null, syncing: false })
  expect(
    manifest()
      .canvases.map((c) => c.id)
      .sort(),
  ).toEqual([first, second].sort())
  expect(manifest().checkpoints).toHaveLength(1)
  expect(await readdir(child('assets'))).toEqual([asset.id])
  expect(await readFile(child('assets', asset.id))).toEqual(Buffer.from(png))
  expect(JSON.stringify(manifest())).not.toContain(path)
  await expect((await request(server, `/api/projects/${a}`)).text()).resolves.not.toContain(path)
  expect((await request(server, projectDirectoryUrl(b))).status).toBe(200)
  expect((await set(b)).status).toBe(409)
  expect((await set(first)).status).toBe(404)
  const entries = (await readdir(child(), { recursive: true, withFileTypes: true })).filter((d) =>
    d.isFile(),
  )
  const files = Object.fromEntries(
    entries.map((e) => {
      const name = join(e.parentPath, e.name)
        .slice(child().length + 1)
        .replaceAll('\\', '/')
      return [name, readFileSync(child(name))]
    }),
  )
  const preview = await request(server, '/api/project-imports', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: zipSync(files),
  })
  expect(await preview.json()).toMatchObject({ counts: { canvases: 2, assets: 1, checkpoints: 1 } })
  const changed = Buffer.alloc(png.length, 42)
  await writeFile(child('assets', asset.id), changed)
  const sync = await request(server, projectDirectoryUrl(a) + '/sync', { method: 'POST' })
  expect(sync.status).toBe(409)
  expect(await readFile(child('assets', asset.id))).toEqual(changed)
  expect(await readFile(server.assets.originalPath(asset.id))).toEqual(Buffer.from(png))
})

it('从旧备份恢复时保留磁盘上更新的项目，避免用恢复副本覆盖它', async () => {
  const { server, a, set, config, manifest } = await setup()
  expect((await set(a)).ok).toBe(true)
  const maintenance = server.maintenance!
  await until(() => !server.assets.activity.busy)
  const backup = await maintenance.backup()
  updateProjectTitle(server.db, 'local', a, '修改后的标题')
  await server.directories!.sync('local', a)
  const restored = await maintenance.restoreCopy(backup.id)
  const copy = await bootServer({ dataDir: restored.path, config })
  await expect(copy.server.directories!.sync('local', a)).rejects.toThrow('清单与上次同步不一致')
  await copy.close()
  expect(manifest().project.title).toBe('修改后的标题')
})

it('更换失败保留旧绑定，自动同步修改，退出时落盘，重启与解绑保留文件', async () => {
  const { a, set, server, path, config, dataDir, root, manifest, close } = await setup()
  const url = projectDirectoryUrl(a)
  expect((await set(a)).status).toBe(200)
  const invalid = join(root, '已有内容')
  await mkdir(join(invalid, 'Plein'), { recursive: true })
  await writeFile(join(invalid, 'Plein', 'manifest.json'), '私人文件')
  expect((await set(a, invalid)).status).toBe(409)
  expect(await readFile(join(invalid, 'Plein', 'manifest.json'), 'utf8')).toBe('私人文件')
  expect(server.directories?.status(a).path).toBe(path)
  updateProjectTitle(server.db, 'local', a, '自动同步')
  await until(
    () => manifest().project.title === '自动同步' && !server.directories?.status(a).syncing,
    8000,
  )
  const other = join(root, '新目录')
  await mkdir(other)
  expect((await set(a, other)).status).toBe(200)
  insertCanvas(server.db, 'local', a, '收尾')
  await close()
  expect(manifest().canvases).toHaveLength(1)
  const saved = join(other, 'Plein', 'manifest.json')
  expect(JSON.parse(await readFile(saved, 'utf8')).canvases).toHaveLength(2)
  const restart = await bootServer({ dataDir, config })
  expect(await (await request(restart.server, url)).json()).toMatchObject({ path: other })
  expect(await (await request(restart.server, url, { method: 'DELETE' })).json()).toMatchObject({
    path: null,
  })
  expect(existsSync(saved)).toBe(true)
}, 15000)

it('断开的设备、被替换的目录和符号链接不会导致越界写入或丢失上一版', async () => {
  const { a, server, path, set, root, child, manifest } = await setup()
  expect((await set(a)).status).toBe(200)
  const sync = () => request(server, projectDirectoryUrl(a) + '/sync', { method: 'POST' })
  const moved = join(root, '已拔出')
  await rename(path, moved)
  expect((await sync()).status).toBe(409)
  expect(existsSync(path)).toBe(false)
  await rename(moved, path)
  expect((await sync()).status).toBe(200)
  await rename(child('canvases'), child('保留'))
  const external = tempDir()
  await symlink(external, child('canvases'), 'dir')
  updateProjectTitle(server.db, 'local', a, '新名字')
  expect((await sync()).status).toBe(409)
  expect(manifest().project.title).toBe('项目 A')
  expect(await readdir(external)).toEqual([])
  expect(server.directories?.status(a).error).toBeTruthy()
  expect((await request(server, '/api/projects/' + a, { method: 'DELETE' })).ok).toBe(true)
  expect(server.directories?.status(a).path).toBeNull()
  expect(existsSync(child('manifest.json'))).toBe(true)
})

it('本机网页有路径边界，桌面端只接受主进程选中的目录，登录服务不开放', async () => {
  const { a, server, set, dataDir } = await setup()
  expect((await set(a, tempDir())).ok).toBe(false)
  expect((await set(a, dataDir)).ok).toBe(false)
  const foreign = insertProjectWithCanvas(server.db, 'other', '别人的项目')
  expect((await request(server, projectDirectoryUrl(foreign))).status).toBe(404)
  const token = 'test-secret'
  const desktop = await bootServer({ config: { desktopToken: token } })
  const id = insertProjectWithCanvas(desktop.server.db, 'local', '本机')
  const cookie = DESKTOP_COOKIE + '=' + token
  const put = (headers: Record<string, string>) =>
    request(desktop.server, projectDirectoryUrl(id), {
      method: 'PUT',
      headers: { cookie, ...headers },
      body: JSON.stringify({ path: tempDir() }),
    })
  expect((await put({})).status).toBe(403)
  expect((await put({ 'X-Plein-Directory': token })).status).toBe(200)
  expect((await bootServer({ config: { auth: 'password' } })).server.directories).toBeNull()
})
