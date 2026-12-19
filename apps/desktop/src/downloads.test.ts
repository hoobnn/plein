import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DesktopProjectDirectory } from '@plein/protocol/local-server'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, Session } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { handleDownloads, showSavedFile } from './downloads'

const desktop = vi.hoisted(() => ({
  showItemInFolder: vi.fn(),
  readPrefs: vi.fn(() => ({ saveDir: '/tmp/作品' })),
  writePrefs: vi.fn(),
}))
vi.mock('electron', () => ({ shell: { showItemInFolder: desktop.showItemInFolder } }))
vi.mock('./prefs', () => ({ readPrefs: desktop.readPrefs, writePrefs: desktop.writePrefs }))

beforeEach(() => vi.clearAllMocks())

function download(
  path: string,
  destroyed = false,
  dirs: DesktopProjectDirectory[] = [],
  url = 'blob:test',
  hash = '#/c/one',
) {
  const session = new EventEmitter()
  const send = vi.fn()
  const win = {
    isDestroyed: () => destroyed,
    webContents: { send, getURL: () => 'http://localhost/' + hash },
  }
  handleDownloads(
    session as unknown as Session,
    () => win as unknown as BrowserWindow,
    () => dirs,
  )
  const item = Object.assign(new EventEmitter(), {
    getURL: () => url,
    getFilename: () => '原名.mp4',
    getSavePath: () => path,
    setSaveDialogOptions: vi.fn(),
  })
  session.emit('will-download', {}, item)
  return { item, send }
}

describe('原生下载', () => {
  it('使用上次目录，成功后保存实际文件名并允许定位该文件', () => {
    const { item, send } = download('/tmp/新目录/改名.mp4')
    expect(item.setSaveDialogOptions).toHaveBeenCalledExactlyOnceWith({
      title: '另存为',
      defaultPath: '/tmp/作品/原名.mp4',
    })
    item.emit('done', {}, 'completed')
    expect(send).toHaveBeenCalledExactlyOnceWith('plein:saved', {
      name: '改名.mp4',
      state: 'completed',
      savePath: '/tmp/新目录/改名.mp4',
    })
    expect(desktop.writePrefs).toHaveBeenCalledExactlyOnceWith({ saveDir: '/tmp/新目录' })
    showSavedFile('/tmp/新目录/改名.mp4')
    expect(desktop.showItemInFolder).toHaveBeenCalledExactlyOnceWith('/tmp/新目录/改名.mp4')
  })

  it('在同项目画布与项目包下载中优先选项目目录，独立于其他项目和全局保存位置', () => {
    const path = realpathSync(tmpdir())
    const dirs = [{ projectId: 'pj_a', canvasIds: ['one', 'two'], path }]
    for (const [hash, url] of [
      ['#/c/two', 'blob:source'],
      ['#/p/pj_a', 'blob:source'],
      ['#/', 'http://localhost/api/projects/pj_a/package?history=1'],
    ] as const) {
      const { item } = download(join(path, '导出.mp4'), false, dirs, url, hash)
      expect(item.setSaveDialogOptions).toHaveBeenCalledWith({
        title: '另存为',
        defaultPath: join(path, '原名.mp4'),
      })
      item.emit('done', {}, 'completed')
    }
    expect(desktop.writePrefs).not.toHaveBeenCalled()
    const other = download('other', false, dirs, 'http://localhost/api/projects/pj_b/package')
    expect(other.item.setSaveDialogOptions).toHaveBeenCalledWith({
      title: '另存为',
      defaultPath: '/tmp/作品/原名.mp4',
    })
  })

  it('外接盘断开、路径变成普通文件或下载没有所属项目时回退到通用目录', () => {
    const file = realpathSync(import.meta.filename)
    for (const [path, hash, closed] of [
      [join(file, '已移走'), '#/c/one', false],
      [file, '#/c/one', false],
      [realpathSync(tmpdir()), '#/', false],
      [realpathSync(tmpdir()), '#/c/one', true],
    ] as const) {
      const dirs = [{ projectId: 'pj_a', canvasIds: ['one'], path }]
      const { item } = download('', closed, dirs, 'blob:video', hash)
      expect(item.setSaveDialogOptions).toHaveBeenCalledExactlyOnceWith({
        title: '另存为',
        defaultPath: '/tmp/作品/原名.mp4',
      })
    }
  })

  it.each(['cancelled', 'interrupted'])('下载 %s 不记录文件或改写目录', (state) => {
    const path = `/tmp/${state}.mp4`
    const { item, send } = download(path)
    item.emit('done', {}, state)
    expect(send).toHaveBeenCalledWith('plein:saved', { name: '原名.mp4', state })
    expect(desktop.writePrefs).not.toHaveBeenCalled()
    showSavedFile(path)
    expect(desktop.showItemInFolder).not.toHaveBeenCalled()
  })

  it('窗口关闭后不发送结果，任意未保存路径和非字符串均不允许定位', () => {
    const { item, send } = download('/tmp/closed.mp4', true)
    item.emit('done', {}, 'completed')
    expect(send).not.toHaveBeenCalled()
    showSavedFile('/tmp/arbitrary-file')
    showSavedFile(null)
    expect(desktop.showItemInFolder).not.toHaveBeenCalled()
  })
})
