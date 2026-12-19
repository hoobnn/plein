/** Real main/preload/server. The harness supplies the picker result and launches the next process. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.versions.electron) {
  const { app, dialog } = await import('electron')
  const profile = process.env.PLEIN_TEST_PROFILE_DIR
  const disk = process.env.PLEIN_TEST_DISK_DIR
  if (!profile || !disk) throw new Error('缺少隔离测试目录')
  app.setPath('userData', profile)
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [join(disk, '项目 A')] })
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: join(disk, '我的画布库') })
  app.relaunch = () => writeFileSync(join(profile, 'relaunch-requested'), 'yes')
  dialog.showMessageBox = async (...args) => {
    const { message, detail } = args.at(-1)
    console.error(message, detail)
    throw new Error(message + ' ' + detail)
  }
  await import('../dist/main.mjs')
} else {
  const { default: test } = await import('node:test')
  const { _electron, expect } = await import('@playwright/test')
  const { default: executablePath } = await import('electron')
  await test('桌面设置 7 → 3，跨目录迁移并在新库执行待恢复、再次备份和重启', async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), 'plein-desktop-migration-')))
    const disk = await realpath(
      await mkdtemp(join(process.env.PLEIN_MIGRATION_TEST_VOLUME || tmpdir(), 'plein-test-disk-')),
    )
    const profile = join(scratch, 'profile')
    await mkdir(profile)
    await mkdir(join(disk, '项目 A'))
    let application
    async function launch() {
      application = await _electron.launch({
        executablePath,
        args: [fileURLToPath(import.meta.url)],
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.startsWith('PLEIN_')),
          ),
          PLEIN_TEST_PROFILE_DIR: profile,
          PLEIN_TEST_DISK_DIR: disk,
          PLEIN_AGENT: '0',
          PLEIN_MCP: '0',
          PLEIN_MOCK_PROVIDER: '1',
        },
      })
      await expect
        .poll(() => application.windows().some((w) => w.url().startsWith('http://127.0.0.1:')), {
          timeout: 30_000,
        })
        .toBe(true)
      return application.windows().find((w) => w.url().startsWith('http://127.0.0.1:'))
    }
    try {
      let page = await launch()
      const api = (path, method = 'GET', data, mime = 'application/json') =>
        page.evaluate(
          async ({ path, method, data, mime }) => {
            const response = await fetch(path, {
              method,
              headers: { 'Content-Type': mime },
              body:
                data === undefined
                  ? undefined
                  : mime === 'application/json'
                    ? JSON.stringify(data)
                    : data,
            })
            if (!response.ok)
              throw new Error(path + ' ' + response.status + ' ' + (await response.text()))
            return response.headers.get('Content-Type')?.includes('json')
              ? response.json()
              : response.text()
          },
          { path, method, data, mime },
        )
      const current = () => page.evaluate(() => window.pleinDesktop.getDataDirectory())
      assert.equal((await current()).path, join(profile, 'data'))
      const { id } = await api('/api/canvases', 'POST', { title: '迁移前的画布' })
      const bytes = 'Plein migration fixture'
      const asset = await api('/api/assets', 'POST', bytes, 'application/octet-stream')
      const backups = []
      for (let i = 0; i < 7; i++) backups.push(await api('/api/maintenance/backups', 'POST'))
      await page.evaluate(() => localStorage.setItem('plein.welcome', '1'))
      await page.reload()
      const { projectId } = await api('/api/canvases/' + id)
      const directoryUrl = '/api/projects/' + projectId + '/directory'
      const folder = join(disk, '项目 A')
      const directoryButton = page.getByRole('button', { name: '项目目录', exact: true }).first()
      await directoryButton.click()
      const panel = page.getByRole('dialog', { name: '项目目录' })
      await panel.getByRole('button', { name: '选择项目目录…' }).click()
      await expect(panel.getByText(folder, { exact: true })).toBeVisible()
      assert.equal((await api(directoryUrl)).path, folder)
      const manifest = JSON.parse(await readFile(join(folder, 'Plein', 'manifest.json'), 'utf8'))
      assert.equal(manifest.project.id, projectId)
      assert.equal(manifest.canvases[0].id, id)
      await panel.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(panel).toBeHidden()
      await application.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.send('plein:menu-command', 'settings'),
      )
      await page.getByRole('button', { name: '数据与备份', exact: true }).click()
      await page.getByRole('spinbutton', { name: '保留最近几份' }).fill('3')
      await page.getByRole('button', { name: '保存设置' }).click()
      await expect(page.getByText('维护设置已保存', { exact: true })).toBeVisible()
      assert.deepEqual(
        (await api('/api/maintenance/status')).backups.map((b) => b.id),
        backups
          .slice(4)
          .reverse()
          .map((b) => b.id),
      )
      assert.equal((await readdir(join(profile, 'data/maintenance/backups'))).length, 3)
      await api('/api/canvases/' + id, 'PATCH', { title: '恢复前快照' })
      const scheduled = await api('/api/maintenance/backups/' + backups[5].id + '/restore', 'POST')
      await page.getByRole('button', { name: '更改数据目录…' }).click()
      await expect(page.getByRole('button', { name: '重启并迁移' })).toBeVisible()
      const destination = join(disk, '我的画布库')
      assert.equal((await current()).pending, destination)
      await Promise.all([
        application.waitForEvent('close'),
        page.getByRole('button', { name: '重启并迁移' }).click(),
      ])
      assert.equal(await readFile(join(profile, 'relaunch-requested'), 'utf8'), 'yes')
      page = await launch()
      assert.deepEqual(await current(), {
        path: destination,
        pending: null,
        fixedReason: undefined,
      })
      assert.equal((await api('/api/canvases/' + id)).title, '迁移前的画布')
      assert.equal(await api('/api/assets/' + asset.id), bytes)
      const restored = await api(
        '/api/maintenance/backups/' + scheduled.preRestoreBackupId + '/restore-copy',
        'POST',
      )
      assert.ok(restored.path.startsWith(join(destination, 'maintenance/restored/')))
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(restored.path, 'plein.db'), { readOnly: true })
      try {
        assert.equal(
          db.prepare('SELECT title FROM canvases WHERE id=?').get(id).title,
          '恢复前快照',
        )
      } finally {
        db.close()
      }
      const fresh = await api('/api/maintenance/backups', 'POST')
      assert.equal(fresh.path, join(destination, 'maintenance/backups', fresh.id))
      const copy = await api('/api/maintenance/backups/' + fresh.id + '/restore-copy', 'POST')
      assert.equal(
        await readFile(join(copy.path, 'assets', asset.id.slice(0, 2), asset.id), 'utf8'),
        bytes,
      )
      await api('/api/canvases/' + id, 'PATCH', { title: '新盘上的修改' })
      await application.close()
      page = await launch()
      assert.equal((await current()).path, destination)
      assert.equal((await api('/api/canvases/' + id)).title, '新盘上的修改')
      assert.equal((await api('/api/maintenance/status')).backups.length, 3)
      // 恢复至设置目录之前的备份不再关联目录，用户磁盘上的文件保持完好。
      assert.equal((await api(directoryUrl)).path, null)
      await readFile(join(folder, 'Plein', 'manifest.json'), 'utf8')
      const original = new DatabaseSync(join(profile, 'data/plein.db'), { readOnly: true })
      try {
        assert.equal(
          original.prepare('SELECT title FROM canvases WHERE id=?').get(id).title,
          '恢复前快照',
        )
      } finally {
        original.close()
      }
    } finally {
      await application?.close().catch(() => {})
      await rm(disk, { recursive: true, force: true })
      await rm(scratch, { recursive: true, force: true })
    }
  })
}
