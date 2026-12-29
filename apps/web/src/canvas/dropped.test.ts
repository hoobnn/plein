import { describe, expect, it } from 'vite-plus/test'
import { droppedFiles, MAX_IMPORT_FILES, visibleFiles } from './dropped'

/** 模拟拖入时 webkitGetAsEntry 给出的文件 / 文件夹条目 */
function file(path: string) {
  const name = path.split('/').pop()!
  return {
    isFile: true,
    isDirectory: false,
    name,
    fullPath: path,
    file: (ok: (f: File) => void) => ok(new File(['x'], name)),
  }
}

function dir(path: string, children: unknown[]) {
  return {
    isFile: false,
    isDirectory: true,
    name: path.split('/').pop()!,
    fullPath: path,
    createReader() {
      // 分两批返回，最后返回空数组表示读完
      const batches = [children.slice(0, 1), children.slice(1), []]
      return { readEntries: (ok: (e: unknown[]) => void) => ok(batches.shift() ?? []) }
    },
  }
}

function transfer(entries: unknown[], files: File[] = []) {
  return {
    items: entries.map((e) => ({ kind: 'file', webkitGetAsEntry: () => e })),
    files,
  } as unknown as DataTransfer
}

describe('拖入的文件', () => {
  it('没有文件夹时原样返回', async () => {
    const f = new File(['x'], 'a.png')
    expect(await droppedFiles(transfer([file('/a.png')], [f]))).toEqual({ files: [f], notes: [] })
  })

  it('文件夹展开成里面的文件，含子文件夹，按路径自然排序，跳过隐藏文件', async () => {
    const tree = dir('/素材', [
      file('/素材/镜头10.png'),
      dir('/素材/配音', [file('/素材/配音/a.wav'), file('/素材/配音/.DS_Store')]),
      file('/素材/镜头2.png'),
      dir('/素材/.git', [file('/素材/.git/HEAD')]),
    ])
    const names = (await droppedFiles(transfer([file('/封面.png'), tree]))).files.map((f) => f.name)
    expect(names).toEqual(['封面.png', '镜头2.png', '镜头10.png', 'a.wav'])
  })

  it('选文件夹时过滤系统文件', () => {
    const names = visibleFiles([
      new File([''], '.DS_Store'),
      new File([''], 'Thumbs.db'),
      new File([''], 'a.md'),
    ]).map((f) => f.name)
    expect(names).toEqual(['a.md'])
  })
})

it.each([0, 1])('有效文件达到上限后再拖入 %i 个才提示超限，发现超限停止读取', async (extra) => {
  let laterRead = false
  const later = {
    ...file('/later'),
    file: () => {
      laterRead = true
      throw new Error('不应继续读取')
    },
  }
  const items = Array.from({ length: MAX_IMPORT_FILES }, (_, i) => file('/素材/' + i + '.png'))
  const input = transfer([
    dir('/素材', [
      file('/素材/Thumbs.db'),
      dir('/素材/子目录', [file('/素材/子目录/.hidden'), ...items]),
    ]),
    ...(extra ? [file('/501.png'), later] : []),
  ])
  const { files, notes } = await droppedFiles(input)
  expect(files).toHaveLength(MAX_IMPORT_FILES)
  expect(files.at(-1)?.name).toBe('499.png')
  expect(notes).toHaveLength(extra)
  if (extra) expect(notes[0]).toContain('最多导入 500 个文件')
  expect(laterRead).toBe(false)
})

it('文件和目录读取失败不误报成功，仍保留同批可读文件', async () => {
  const missing = {
    ...file('/文件夹/broken.txt'),
    file: (_: unknown, reject: () => void) => reject(),
  }
  const unreadable = {
    ...dir('/坏目录', []),
    createReader: () => ({
      readEntries: (_: unknown, reject: () => void) => reject(),
    }),
  }
  const { files, notes } = await droppedFiles(
    transfer([dir('/文件夹', [missing, file('/文件夹/a.png')]), unreadable]),
  )
  expect(files.map((f) => f.name)).toEqual(['a.png'])
  expect(notes[0]).toContain('2 个文件或文件夹读取失败')
  const allFailed = await droppedFiles(transfer([unreadable]))
  expect(allFailed.files).toEqual([])
  expect(allFailed.notes[0]).toContain('读取失败')
})
