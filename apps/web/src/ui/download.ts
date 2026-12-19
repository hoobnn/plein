/** 浏览器异步接手本地导出文件，延后释放 URL，避免批量导出时积存 Blob。 */
export function downloadBlob(blob: Blob, filename: string) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  try {
    link.href = url
    link.download = filename.replace(/[\\/:*?"<>|]/g, '_')
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
