import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vite-plus/test'
import { tempDir } from '../testing'
import { subtitleCredentialUsage, subtitleUsageReader, writeRecord } from './journal'

it('配置读取复用字幕用量，原子替换记录后重新统计并排除已处理任务', () => {
  const root = tempDir()
  const file = join(root, 'job.json')
  const read = subtitleUsageReader(root)
  const stored = {
    assetId: 'a',
    model: 'plein/mock:audio',
    record: { state: 'pending' as const, remoteId: 'r', credentialId: 'one' },
  }
  writeRecord(file, stored)
  const before = read()
  expect(before).toEqual({ 'plein/mock': { one: 1 } })
  expect(read()).toBe(before)
  writeRecord(file, { ...stored, dismissed: true })
  expect(read()).toEqual({})
})

it('字幕密钥用量聚合、模型回退与坏 JSON 隔离', () => {
  const root = tempDir()
  writeRecord(join(root, 'fallback.json'), {
    assetId: 'a',
    model: 'plein/mock:audio',
    record: { state: 'pending', remoteId: 'r1', credentialId: 'one' },
  })
  writeRecord(join(root, 'explicit.json'), {
    assetId: 'b',
    model: 'acme/other:model',
    record: {
      state: 'fetched',
      outputs: [],
      provider: 'plein/mock',
      credentialId: 'one',
    },
  })
  writeRecord(join(root, 'unknown.json'), {
    assetId: 'c',
    model: 'acme/other:model',
    record: { state: 'unknown', at: 1, message: '未知', credentialId: 'two' },
  })
  writeRecord(join(root, 'done.json'), {
    assetId: 'd',
    model: 'plein/mock:audio',
    record: {
      state: 'done',
      result: { outputs: [], assets: [] },
      credentialId: 'one',
    },
  })
  writeFileSync(join(root, 'broken.json'), '{not json')

  expect(subtitleCredentialUsage(root)).toEqual({
    'plein/mock': { one: 2 },
    'acme/other': { two: 1 },
  })
})
