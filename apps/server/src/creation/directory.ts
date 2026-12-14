import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { localDirectory, openLocalFile, type LocalAccess } from '../files/local-path'

export const reference = z.object({
  alias: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[^={}\r\n]+$/),
  key: z.string().startsWith('cast/').max(200),
})
export type Entry = {
  key: string
  kind: 'text' | 'image' | 'video'
  text: string
  refs: z.infer<typeof reference>[]
  duration?: number
  path?: string
}

function sections(text: string) {
  const headers = [...text.matchAll(/^##[ \t]+(.+?)\s*$/gm)]
  return headers.map((h, i) => ({
    name: h[1]!.trim(),
    body: text.slice(h.index + h[0].length, headers[i + 1]?.index).trim(),
  }))
}

function shots(episode: string, text: string): Entry[] {
  const durations = new Map(
    [...text.matchAll(/^\|\s*(S\d+)\s*\|\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*\|/gm)].map((m) => [
      m[1]!,
      Number(m[2]),
    ]),
  )
  const refs = new Map<string, Entry['refs']>()
  for (const block of text.matchAll(/<!--\s*生成参考([\s\S]*?)-->/g)) {
    let current: string | undefined
    for (const line of block[1]!
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)) {
      if (/^S\d+$/.test(line)) {
        current = line
        continue
      }
      if (!current) continue
      const m = /^(.+?)\s*=\s*(file|node):(cast\/.+)$/.exec(line)
      if (!m || (m[2] === 'file' && !/\.(png|jpe?g|webp)$/i.test(m[3]!)))
        throw new Error(
          episode +
            '/' +
            current +
            ' 的生成参考须为 别名=file:cast/文件.png 或 别名=node:cast/名称.造型',
        )
      const key = m[2] === 'file' ? m[3]!.replace(/\.[^.]+$/, '') : m[3]!
      const list = refs.get(current) ?? []
      list.push(reference.parse({ alias: m[1]!.trim(), key: key.normalize('NFC') }))
      refs.set(current, list)
    }
  }
  const rows = sections(text)
  if (!rows.length || rows.some((r) => !/^S\d+$/.test(r.name)))
    throw new Error(episode + ' 分镜需要 ## S01 格式的标题')
  for (const name of refs.keys())
    if (!rows.some((r) => r.name === name)) throw new Error(episode + ' 未找到参考所属的 ' + name)
  return rows.map(({ name, body }) => {
    const list = refs.get(name) ?? []
    if (new Set(list.map((r) => r.alias)).size !== list.length)
      throw new Error(episode + '/' + name + ' 有重复参考别名')
    return {
      key: episode + '/' + name,
      kind: 'video',
      text: body,
      refs: list,
      duration: durations.get(name),
    }
  })
}

export async function readWorkspace(access: LocalAccess, input: string) {
  const root = await localDirectory(access, input)
  const entries = new Map<string, Entry>()
  const media = new Map<string, string>()
  let bytes = 0
  function add(e: Entry) {
    if (entries.has(e.key) || e.key.length > 200 || !e.text.trim())
      throw new Error('重复、过长或正文为空的创作条目 ' + e.key)
    entries.set(e.key, e)
  }
  async function files(dir: string) {
    const folder = join(root, dir)
    try {
      if ((await localDirectory(access, folder)) !== folder)
        throw new Error('创作子目录不能是符号链接')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const rows = await readdir(folder, { withFileTypes: true })
    if (rows.length > 2000) throw new Error('目录条目过多，请按项目拆分')
    return rows
      .filter((r) => !r.name.startsWith('.') && (dir === 'out' ? r.isDirectory() : r.isFile()))
      .map((r) => r.name)
      .sort()
  }
  for (const dir of ['story', 'cast', 'shots']) {
    for (const file of await files(dir)) {
      const path = join(root, dir, file)
      const name = file.replace(/\.[^.]+$/, '').normalize('NFC')
      if (dir === 'cast' && /\.(png|jpe?g|webp)$/i.test(file)) {
        const key = 'cast/' + name
        if (media.has(key)) throw new Error('同名图片请用 attach_external_results 追加候选 ' + key)
        media.set(key, path)
      }
      if (!file.endsWith('.md') || (dir === 'shots' && !/^E\d+$/.test(name))) continue
      const { handle, size } = await openLocalFile(access, path, 1024 * 1024)
      let text: string
      try {
        bytes += size
        if (bytes > 4 * 1024 * 1024) throw new Error('项目文本超过 4 MiB')
        text = (await handle.readFile('utf8')).replaceAll('\r\n', '\n').trim()
      } finally {
        await handle.close()
      }
      if (dir === 'shots') shots(name, text).forEach(add)
      else if (dir === 'story') add({ key: 'story/' + name, kind: 'text', text, refs: [] })
      else
        for (const { name: variant, body } of sections(text)) {
          if (variant === '设定' && !body) continue
          add({
            key: 'cast/' + name + '.' + variant,
            kind: variant === '设定' ? 'text' : 'image',
            text: body,
            refs: [],
          })
        }
    }
  }
  for (const episode of await files('out')) {
    if (!/^E\d+$/.test(episode)) continue
    for (const file of await files('out/' + episode))
      if (/^S\d+\.mp4$/i.test(file))
        media.set(episode + '/' + file.slice(0, -4), join(root, 'out', episode, file))
  }
  for (const [key, path] of media) {
    const e = entries.get(key)
    if (e && e.kind !== 'text') e.path = path
    else if (!e && key.startsWith('cast/'))
      entries.set(key, { key, kind: 'image', text: '', refs: [], path })
  }
  if (!entries.size || entries.size > 500 || media.size > 500)
    throw new Error('需要 1–500 个创作条目，请核对 story、cast、shots 目录')
  return { root, entries: [...entries.values()] }
}
