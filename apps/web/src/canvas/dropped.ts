/** 一次导入的文件数上限，误拖进整个素材盘时不至于卡死 */
export const MAX_IMPORT_FILES = 500

const visible = (name: string) => !name.startsWith('.') && name !== 'Thumbs.db'

/** 隐藏文件和系统文件（.DS_Store、Thumbs.db 等）不导入 */
export function visibleFiles(files: File[]) {
  return files.filter((f) => visible(f.name))
}

/**
 * 拖入的文件；拖进文件夹时展开成里面的文件（含子文件夹，文件夹内按路径排序，跳过隐藏文件）。
 * 必须在 drop 事件里同步调用：事件结束后 DataTransfer 就读不到了。
 */
export async function droppedFiles(dt: DataTransfer): Promise<{ files: File[]; notes: string[] }> {
  const entries = [...dt.items].filter((i) => i.kind === 'file').map((i) => i.webkitGetAsEntry?.())
  if (!entries.some((e) => e?.isDirectory)) return { files: [...dt.files], notes: [] }

  const files: File[] = []
  const notes: string[] = []
  let truncated = false
  let failed = 0
  type Found = Array<{ path: string; file: File }>
  async function walk(entry: FileSystemEntry, found: Found) {
    if (!visible(entry.name)) return
    try {
      if (entry.isFile) {
        const file = await new Promise<File>((resolve, reject) =>
          (entry as FileSystemFileEntry).file(resolve, reject),
        )
        if (!visible(file.name)) return
        // 第 501 个可读文件确认超限，立即停止遍历。未读取的部分不估算数量。
        if (files.length + found.length >= MAX_IMPORT_FILES) truncated = true
        else found.push({ path: entry.fullPath, file })
        return
      }
      if (!entry.isDirectory) return
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject),
        )
        if (!batch.length) return
        for (const child of batch) {
          await walk(child, found)
          if (truncated) return
        }
      }
    } catch {
      // 单个文件或目录不可读时继续导入其他条目，保留本批失败信息。
      failed++
    }
  }
  for (const entry of entries) {
    if (!entry) {
      failed++
      continue
    }
    const found: Found = []
    await walk(entry, found)
    found.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }))
    files.push(...found.map((f) => f.file))
    if (truncated) break
  }
  if (truncated) notes.push(`一次最多导入 ${MAX_IMPORT_FILES} 个文件，其余文件未导入`)
  if (failed) notes.push(`${failed} 个文件或文件夹读取失败，未导入其中的部分或全部内容`)
  return { files, notes }
}
