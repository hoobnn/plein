import { copyFile, constants, mkdtemp, rm } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Page, Request } from 'playwright-core'
import { z } from 'zod'
import type { PublishSource } from '../media-provider'
import type { RemoteItem, SyncFields } from '../provider'
import { atProject, isResponse, KlingError, openGraph, readData } from './browser'
import {
  decodeGraph,
  graphLayout,
  graphPath,
  klingOrigin,
  readNote,
  writeNote,
  type KlingGraph,
} from './graph'

const changed = () => new KlingError('可灵项目、便签或选择位置已变化，请刷新差异后重新核对。')
const ops = z.object({
  ops: z
    .array(
      z.object({
        action: z.string(),
        payload: z
          .object({
            nodeId: z.string().min(1),
            nodeType: z.string().optional(),
            text: z.string().optional(),
          })
          .passthrough(),
      }),
    )
    .min(1),
})

/** Only let the editor save the note the user reviewed. Do not manufacture requests or identifiers. */
export function noteGuard(target: string, text: string, existing?: string) {
  let id = existing
  function check(request: Request) {
    const url = new URL(request.url())
    if (
      url.origin !== klingOrigin ||
      url.pathname !== graphPath + 'ops' ||
      request.method() !== 'POST' ||
      url.searchParams.get('graphId') !== target ||
      url.searchParams.getAll('graphId').length !== 1
    )
      return false
    const parsed = ops.safeParse(request.postDataJSON())
    if (!parsed.success) return false
    let next = id
    for (const { action, payload } of parsed.data.ops) {
      if (
        action === 'CREATE_CANVAS' &&
        !next &&
        payload.nodeType === 'NOTE' &&
        (payload.text === undefined || payload.text === '' || payload.text === text)
      )
        next = payload.nodeId
      else if (
        action !== 'UPDATE_CANVAS' ||
        payload.nodeId !== next ||
        payload.text !== text ||
        Object.keys(payload).some((key) => key !== 'nodeId' && key !== 'text')
      )
        return false
    }
    id = next
    return true
  }
  return { check, id: () => id }
}

async function editPoint(page: Page, graph: KlingGraph, existing?: RemoteItem) {
  const canvas = page.locator('.tb-viewport canvas').first()
  await canvas.waitFor({ state: 'visible' })
  const view = await canvas.boundingBox()
  if (!view) throw changed()
  const style = await page.locator('.stl-world[style*="scale("]').first().getAttribute('style')
  const match = /translate\(([-.\d]+)px,\s*([-.\d]+)px\)\s*scale\(([.\d]+)\)/.exec(style ?? '')
  if (!match || !Number(match[3])) throw changed()
  const zoom = Number(match[3])
  const toScreen = (n: KlingGraph['nodes'][number]) => {
    const box = graphLayout(n, graph.coverScale ?? 1)
    return {
      x: Number(match[1]) + box.x * zoom,
      y: Number(match[2]) + box.y * zoom,
      w: (box.width ?? 0) * zoom,
      h: (box.height ?? 0) * zoom,
    }
  }
  if (existing) {
    const n = graph.nodes.find((n) => n.id === existing.id)
    if (!n || n.nodeType !== 'NOTE' || n.parentId || n.show === false) throw changed()
    const { x, y, w, h } = toScreen(n)
    if (
      x + w / 2 < 60 ||
      y + h / 2 < 55 ||
      x + w / 2 > view.width - 10 ||
      y + h / 2 > view.height - 40
    )
      throw changed()
    return { x: view.x + x + w / 2, y: view.y + y + h / 2, original: n.text ?? '' }
  }
  const boxes = graph.nodes.filter((n) => !n.parentId && n.show !== false).map(toScreen)
  for (let y = 105; y < view.height - 70; y += 60) {
    for (let x = 105; x < view.width - 50; x += 60) {
      if (
        !boxes.some(
          (b) =>
            x + zoom * 200 > b.x && y + zoom * 200 > b.y && x < b.x + b.w + 8 && y < b.y + b.h + 8,
        )
      )
        return { x: view.x + x, y: view.y + y, original: '' }
    }
  }
  throw new KlingError('可灵画布可见区域没有放置新便签的空间。请整理后重试。')
}

export async function saveNote(
  page: Page,
  graph: KlingGraph,
  fields: SyncFields,
  existing?: RemoteItem,
) {
  const target = graph.graphId
  const text = writeNote(fields)
  const point = await editPoint(page, graph, existing)
  const original = readNote(point.original)
  if (
    !atProject(page, target) ||
    (existing &&
      (existing.fields.title !== original.title || existing.fields.text !== original.text))
  )
    throw changed()
  const guard = noteGuard(target, text, existing?.id)
  const pattern = '**/canvas-graphs/ops*'
  await page.route(pattern, async (route) => {
    let approved = false
    try {
      approved = atProject(page, target) && guard.check(route.request())
    } catch {
      /* unknown write */
    }
    if (approved) await route.continue()
    else await route.abort()
  })
  try {
    if (existing) await page.mouse.dblclick(point.x, point.y)
    else {
      await page.locator('.canvas-side-toolbar button:has([icon-name="IconCanvasNote"])').click()
      await page.locator('.tb-viewport--note-create').waitFor()
      await page.mouse.click(point.x, point.y)
    }
    const editor = page.locator('textarea.tb-editor--note')
    if ((await editor.inputValue()) !== point.original || !atProject(page, target)) throw changed()
    if (text !== point.original) {
      const [receipt] = await Promise.all([
        page.waitForResponse((r) => {
          if (!isResponse(r, graphPath + 'ops')) return false
          const data = ops.safeParse(r.request().postDataJSON())
          return (
            !!data.success &&
            data.data.ops.some((op) => op.payload.nodeId === guard.id() && op.payload.text === text)
          )
        }),
        (async () => {
          await editor.fill(text)
          await editor.blur()
        })(),
      ])
      if (z.object({ graphId: z.string() }).parse(await readData(receipt)).graphId !== target)
        throw changed()
    }
    const id = guard.id()
    const saved = await openGraph(page, target)
    if (!id || !saved.nodes.some((n) => n.id === id && n.nodeType === 'NOTE' && n.text === text))
      throw changed()
    return id
  } finally {
    await page.unroute(pattern)
  }
}

export function publicationName(source: PublishSource, operation: string) {
  const ext = extname(source.path).toLowerCase()
  if (!['.png', '.jpg', '.jpeg', '.mp4', '.mov', '.mp3', '.wav'].includes(ext))
    throw new KlingError('可灵支持上传 PNG、JPEG、MP4、MOV、MP3 和 WAV 文件。')
  const title = basename(source.title, extname(source.title))
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .slice(0, 28)
  return `${title || 'Plein'}-plein-${operation}${ext}`
}

export async function publishFile(
  page: Page,
  graph: KlingGraph,
  source: PublishSource,
  operation: string,
  completed: boolean,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const filename = publicationName(source, operation)
  const marker = '-plein-' + operation + extname(filename)
  const target = graph.graphId
  const find = (snapshot: KlingGraph) => {
    const matches = decodeGraph(snapshot).files.filter(
      (f) => f.filename?.endsWith(marker) && f.media.kind === source.kind,
    )
    if (matches.length > 1) throw new KlingError('发现多个相同的可灵发布标记，请核对线上项目。')
    return matches[0]?.media
  }
  const existing = find(graph)
  if (existing) return existing
  if (completed || !atProject(page, target))
    throw new KlingError('可灵原发布记录已变化，请核对线上项目。')
  const dir = await mkdtemp(join(tmpdir(), 'plein-kling-upload-'))
  try {
    const path = join(dir, filename)
    await copyFile(source.path, path, constants.COPYFILE_EXCL)
    signal?.throwIfAborted()
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('.canvas-side-toolbar button[aria-label="本地上传"]').click(),
    ])
    if (!atProject(page, target)) throw changed()
    signal?.throwIfAborted()
    // A placeholder card can be saved before the upload completes. Keep the original page alive
    // until the editor saves the material and only confirm a matching file in a fresh snapshot.
    let sawFile = false
    const [receipt] = await Promise.all([
      page.waitForResponse(
        (r) => {
          if (
            !isResponse(r, graphPath + 'ops') ||
            new URL(r.url()).searchParams.get('graphId') !== target
          )
            return false
          const body = r.request().postData() ?? ''
          sawFile ||= body.includes(marker)
          return sawFile && body.includes('materialId')
        },
        { timeout: 120_000 },
      ),
      chooser.setFiles(path),
    ])
    await readData(receipt)
    const verified = find(await openGraph(page, target))
    if (!verified) throw new KlingError('可灵素材上传尚未得到确认，请先刷新项目核对。')
    return verified
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
