import { mockProvider } from '@plein/providers'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { bootServer } from '../testing'
import {
  type CallJournal,
  type CallRecord,
  recordOutputs,
  restoreOutputs,
} from './provider-protocol'

afterEach(() => vi.restoreAllMocks())

it('并发暂存 15 MiB 的字节输出不做 Base64 编码，入库失败后仍可恢复', async () => {
  const { server } = await bootServer()
  const data = new Uint8Array(15 * 1024 * 1024).fill(7)
  const submit = vi.spyOn(mockProvider, 'submit').mockResolvedValue({
    state: 'succeeded',
    outputs: [{ type: 'file', kind: 'audio', mime: 'application/octet-stream', data }],
  })
  const records = new Map<string, CallRecord>()
  const store: CallJournal = {
    id: 'spool-job',
    get: (key) => records.get(key),
    set: (key, record) => {
      records.set(key, record)
    },
    delete: (key) => {
      records.delete(key)
    },
  }
  const call = (key: string) =>
    server.plugins.call(
      'audio.speech',
      'plein/mock:audio',
      { text: '暂存' },
      { ownerId: 'local', journal: { store, key } },
    )
  const ingest = vi.spyOn(server.assets, 'ingest').mockRejectedValue(new Error('offline'))
  const encode = vi.spyOn(Buffer.prototype, 'toString')
  try {
    const results = await Promise.allSettled([call('first'), call('second')])
    for (const result of results)
      expect(result).toMatchObject({ status: 'rejected', reason: { stage: 'fetch_failed' } })
    for (const key of ['first', 'second']) {
      const saved = records.get(key)
      expect(saved).toMatchObject({
        state: 'fetched',
        outputs: [{ spool: { state: 'ready', bytes: data.byteLength, callKey: key } }],
      })
      expect(JSON.stringify(saved).length).toBeLessThan(2000)
    }
    expect(
      encode.mock.calls.some(
        ([format], index) =>
          format === 'base64' &&
          (encode.mock.contexts[index] as Buffer).byteLength === data.byteLength,
      ),
    ).toBe(false)
  } finally {
    encode.mockRestore()
    ingest.mockRestore()
  }
  const recovered = await call('first')
  const output = recovered.outputs[0]
  expect(output?.type === 'file' && output.data?.byteLength).toBe(data.byteLength)
  expect(records.get('first')?.state).toBe('done')
  expect(submit).toHaveBeenCalledTimes(2)
})

it('无磁盘绑定的旧日志仍可内联和还原字节切片，超预算文件保持 dropped', () => {
  const data = new Uint8Array([1, 2, 3, 4]).subarray(1, 3)
  const file = { type: 'file' as const, kind: 'audio' as const, mime: 'audio/wav', data }
  const saved = recordOutputs([file])
  expect(saved[0]).toHaveProperty('base64', 'AgM=')
  expect(restoreOutputs(saved)).toEqual([file])
  expect(
    recordOutputs([{ ...file, data: new Uint8Array(16 * 1024 * 1024 + 1) }])[0],
  ).toHaveProperty('dropped', true)
})
