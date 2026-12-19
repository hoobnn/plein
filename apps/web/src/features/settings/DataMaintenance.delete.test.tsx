// @vitest-environment happy-dom
import { expect, it } from 'vite-plus/test'
import { mockFetch } from '../../testing/fetch'
import { renderApp, screen, waitFor, within } from '../../testing/render'
import { DataMaintenance } from './DataMaintenance'

const setup = () => {
  const backups = ['source', 'snapshot', 'a', 'b'].map((id, i) => ({
    id,
    path: '/backups/' + id,
    createdAt: i * 1000,
    bytes: 120,
  }))
  const paths = ['assets/ab/linked', 'assets/cd/retained']
  const status = {
    settings: {
      autoBackup: false,
      intervalHours: 24,
      keepBackups: 7,
      unusedDays: 30,
      trashDays: 30,
    },
    running: null,
    lastBackupAt: null,
    nextBackupAt: null,
    lastError: null,
    backups,
    pendingRestore: { backupId: 'source', backupCreatedAt: 0, preRestoreBackupId: 'snapshot' },
    trash: [],
    skippedSymlinks: paths,
  }
  const actions: unknown[] = []
  mockFetch(async (request) => {
    const path = new URL(request.url).pathname
    if (path === '/api/maintenance/status') return Response.json(status)
    if (path === '/api/maintenance/space')
      return Response.json({ assets: 0, total: 0, unusedAssets: 0 })
    if (path === '/api/maintenance/backups' && request.method === 'DELETE') {
      const body = (await request.json()) as { ids: string[] }
      actions.push(body)
      status.backups = status.backups.filter((b) => !body.ids.includes(b.id))
      return Response.json({ deleted: body.ids.length, bytes: body.ids.length * 120 })
    }
    if (path === '/api/maintenance/symlinks/preview') {
      actions.push(await request.json())
      return Response.json({
        token: 'confirmed',
        paths: [paths[0]],
        protected: [{ path: paths[1], reason: '仍有引用' }],
        unusedAssets: 1,
      })
    }
    if (path === '/api/maintenance/symlinks/cleanup') {
      actions.push(await request.json())
      status.skippedSymlinks = paths.slice(1)
      return Response.json({ deleted: 1 })
    }
    return undefined
  })
  return { ...renderApp(<DataMaintenance />), actions, paths }
}

it('单份删除默认聚焦取消，取消不提交。批量全选排除恢复中的两份，更新列表和数量', async () => {
  const { user, actions } = setup()
  const controls = await screen.findAllByRole<HTMLButtonElement>('button', { name: /^删除备份 / })
  expect(controls.map((el) => el.disabled)).toEqual([true, true, false, false])
  await user.click(controls[2]!)
  const dialog = await screen.findByRole('dialog', { name: '删除这份备份？' })
  const cancel = within(dialog).getByRole('button', { name: '取消' })
  await waitFor(() => expect(document.activeElement).toBe(cancel))
  await user.click(cancel)
  expect(actions).toEqual([])
  await user.click(screen.getByRole('button', { name: '清理备份' }))
  const all = screen.getByRole('checkbox', { name: '全选可删除的备份' })
  await user.click(screen.getAllByRole('checkbox', { name: /^选择 / })[0]!)
  expect(all.getAttribute('aria-checked')).toBe('mixed')
  await user.click(all)
  await user.click(screen.getByRole('button', { name: '删除所选（2）' }))
  await user.click(await screen.findByRole('button', { name: '确认删除' }))
  await screen.findByText(/已删除 2 份备份/)
  expect(actions).toEqual([{ ids: ['a', 'b'] }])
  await waitFor(() => expect(screen.getAllByRole('button', { name: /^删除备份 / })).toHaveLength(2))
})

it('链接只在预检和确认后清理，显示保留原因，完成后只显示保留项', async () => {
  const { user, actions, paths } = setup()
  await user.click(await screen.findByRole('button', { name: '清理全部链接' }))
  const dialog = await screen.findByRole('dialog', { name: '清理 1 个符号链接？' })
  expect(dialog.textContent).toContain('目标文件和目录会保留')
  expect(dialog.textContent).toContain('仍有引用')
  expect(dialog.textContent).toContain('1 个无引用素材')
  expect(actions).toEqual([{ paths }])
  await user.click(within(dialog).getByRole('button', { name: '确认清理链接' }))
  await screen.findByText(/已清理 1 个符号链接/)
  expect(actions).toEqual([{ paths }, { token: 'confirmed' }])
  await waitFor(() => expect(screen.queryByText(paths[0]!)).toBeNull())
  expect(screen.getByText(paths[1]!)).toBeTruthy()
})
