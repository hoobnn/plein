import { execFileSync } from 'node:child_process'
import { strFromU8, unzipSync } from 'fflate'
import { expect, it } from 'vite-plus/test'
import { describeSourceFiles, zipSourceProject } from './source-archive'

it('清单按路径排序，ZIP 保留原始文件顺序及历史清单格式', () => {
  const entries = { 'z.txt': new Uint8Array(), 'a.txt': new TextEncoder().encode('abc') }
  expect(describeSourceFiles(entries)).toEqual([
    {
      path: 'a.txt',
      bytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    },
    {
      path: 'z.txt',
      bytes: 0,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
  ])
  const archive = unzipSync(zipSourceProject(entries, { title: '字幕' }))
  expect(Object.keys(archive)).toEqual(['z.txt', 'a.txt', 'manifest.json'])
  expect(strFromU8(archive['a.txt']!)).toBe('abc')
  expect(strFromU8(archive['manifest.json']!)).toBe('{\n  "title": "字幕"\n}\n')
})

it('西半球也能写出 ZIP 所支持的最早本地日期', () => {
  const script = `
    const { zipSourceProject } = await import(process.argv[1])
    const zip = Buffer.from(zipSourceProject({}, {}))
    process.stdout.write(JSON.stringify([zip.readUInt16LE(10), zip.readUInt16LE(12)]))
  `
  const result = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      script,
      new URL('./source-archive.ts', import.meta.url).href,
    ],
    {
      cwd: new URL('../../', import.meta.url),
      env: { ...process.env, TZ: 'America/Los_Angeles' },
      encoding: 'utf8',
    },
  )
  // DOS 时间 00:00，日期 1980-01-01（月份和日期各占自己的位）。
  expect(JSON.parse(result)).toEqual([0, 33])
})
