// @vitest-environment happy-dom
import { SYNC_EPOCH_HEADER } from '@plein/protocol'
import { expect, it } from 'vite-plus/test'
import { api } from '../api/client'
import { setSyncEpoch } from '../api/http'
import { mockFetch } from '../testing/fetch'
import { waitFor } from '../testing/render'
import { useSession } from './session'

it('恢复后写入使用已采纳的代号，刷新期间迟到的旧回执不能覆盖新代号', async () => {
  const initial = useSession.getState()
  const current = crypto.randomUUID()
  const old = crypto.randomUUID()
  const writes: Request[] = []
  let reads = 0
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  mockFetch(async (request) => {
    if (new URL(request.url).pathname === '/api/session') {
      const first = ++reads === 1
      if (first) await pending
      return Response.json({
        principal: { id: 'local', role: 'owner' },
        authRequired: false,
        needsSetup: false,
        syncEpoch: first ? old : current,
      })
    }
    writes.push(request)
    return new Response(null, { status: 204 })
  })
  try {
    const stale = initial.refresh()
    await waitFor(() => expect(reads).toBe(1))
    await initial.refresh()
    release()
    await stale
    await api.renameCanvas('c', '新名称')
    await api.deleteCanvas('c')
    expect(writes.map((r) => r.headers.get(SYNC_EPOCH_HEADER))).toEqual([current, current])
    expect(writes[0]!.headers.get('content-type')).toBe('application/json')
  } finally {
    release()
    useSession.setState(initial, true)
    setSyncEpoch(initial.info?.syncEpoch)
  }
})

it('同批过期响应仅触发一轮会话读取，旧回执不会重启已结束的刷新', async () => {
  let reads = 0
  let release!: () => void
  let finishOld!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  const old = new Promise<void>((resolve) => {
    finishOld = resolve
  })
  mockFetch(async (request) => {
    const path = new URL(request.url).pathname
    if (path === '/api/session') {
      reads++
      await waiting
      return Response.json({ principal: null, authRequired: true, needsSetup: false })
    }
    if (path === '/api/projects/slow') await old
    return Response.json({ message: '请重新连接' }, { status: 401 })
  })
  const late = api.project('slow')
  const results = await Promise.allSettled(Array.from({ length: 50 }, () => api.projects()))
  expect(results.every(({ status }) => status === 'rejected')).toBe(true)
  expect(reads).toBe(1)
  release()
  await waitFor(() => expect(useSession.getState().refreshing).toBe(false))
  finishOld()
  await expect(late).rejects.toMatchObject({ status: 401 })
  expect(reads).toBe(1)
  await expect(api.projects()).rejects.toMatchObject({ status: 401 })
  expect(reads).toBe(2)
  await waitFor(() => expect(useSession.getState().refreshing).toBe(false))
})
