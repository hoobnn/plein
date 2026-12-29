import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { SYNC_EPOCH_HEADER, SessionInfo, type Canvas } from '@plein/protocol'
import { describe, expect, it } from 'vite-plus/test'
import { WebSocket } from 'ws'
import { WebsocketProvider } from 'y-websocket'
import * as Y from 'yjs'
import { startTestServer, tempDir, until } from '../testing'
import { readSyncEpoch, syncEpochFile } from './epoch'

function marker(dataDir: string, value: string) {
  const path = syncEpochFile(dataDir)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

async function session(base: string) {
  const response = await fetch(base + '/api/session')
  expect(response.headers.get('cache-control')).toContain('no-store')
  return SessionInfo.parse(await response.json())
}

async function rejected(url: string) {
  const ws = new WebSocket(url)
  const messages: unknown[] = []
  ws.on('message', (message) => messages.push(message))
  const code = await new Promise<number>((resolve, reject) => {
    ws.on('close', resolve)
    ws.on('error', reject)
  })
  expect(code).toBe(4409)
  expect(messages).toEqual([])
}

describe('恢复后的同步代号', () => {
  it('未恢复时兼容原地址，标记损坏时不能退回旧同步通道', async () => {
    const dataDir = tempDir()
    expect(await readSyncEpoch(dataDir)).toBe('')
    marker(dataDir, '')
    await expect(readSyncEpoch(dataDir)).rejects.toThrow('同步标记损坏')
    marker(dataDir, 'invalid')
    await expect(readSyncEpoch(dataDir)).rejects.toThrow('同步标记损坏')
  })

  it('旧页和旧客户端不能改名或删除已恢复的画布，新页面和既有脚本仍可写入', async () => {
    const dataDir = tempDir()
    const epoch = randomUUID()
    marker(dataDir, epoch)
    const { base } = await startTestServer({ dataDir })
    const response = await fetch(base + '/api/canvases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '备份画布' }),
    })
    expect(response.ok).toBe(true)
    const { id } = (await response.json()) as Canvas
    const url = base + '/api/canvases/' + id
    const rename = (token: string) =>
      fetch(url, {
        method: 'PATCH',
        headers: { origin: base, [SYNC_EPOCH_HEADER]: token, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '新标题' }),
      })
    const stale = await rename(randomUUID())
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: 'workspace_restored' })
    expect((await fetch(url, { method: 'DELETE', headers: { origin: base } })).status).toBe(409)
    expect(
      (await fetch(url, { method: 'DELETE', headers: { 'sec-fetch-site': 'same-origin' } })).status,
    ).toBe(409)
    expect(await (await fetch(url)).json()).toMatchObject({ title: '备份画布' })
    expect(await (await rename(epoch)).json()).toMatchObject({ title: '新标题' })
  })

  it('旧标签页无法加入房间，原画布不存在时也不通知它清空缓存；新代号可同步和重启', async () => {
    const first = await startTestServer()
    const { dataDir } = first
    expect((await session(first.base)).syncEpoch).toBeUndefined()
    const canvas = (await (
      await fetch(first.base + '/api/canvases', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as Canvas
    await first.close()
    const epoch = randomUUID()
    marker(dataDir, epoch)
    const next = await startTestServer({ dataDir })
    expect((await session(next.base)).syncEpoch).toBe(epoch)
    const url = next.base.replace('http', 'ws') + '/sync'
    await rejected(url + '/' + canvas.id)
    await rejected(url + '/' + randomUUID() + '/' + canvas.id)
    await rejected(url + '/cv_missing')
    const doc = new Y.Doc()
    const provider = new WebsocketProvider(url + '/' + epoch, canvas.id, doc, {
      WebSocketPolyfill: WebSocket as never,
      disableBc: true,
    })
    try {
      await until(() => provider.synced)
      doc.getMap('meta').set('test', 'current')
      await until(
        () => next.server.rooms.get(canvas.id).doc.getMap('meta').get('test') === 'current',
      )
    } finally {
      provider.destroy()
      doc.destroy()
    }
    await next.close()
    const again = await startTestServer({ dataDir })
    expect((await session(again.base)).syncEpoch).toBe(epoch)
    expect(again.server.rooms.get(canvas.id).doc.getMap('meta').get('test')).toBe('current')
    await again.close()
    marker(dataDir, randomUUID())
    const restored = await startTestServer({ dataDir })
    await rejected(restored.base.replace('http', 'ws') + '/sync/' + epoch + '/' + canvas.id)
  })
})
