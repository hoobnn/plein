import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type Page, test } from './fixtures'
import {
  addResults,
  addNode,
  clickRun,
  edgesInto,
  elements,
  newProject,
  revealGenerator,
  waitNode,
  zoomTo,
} from './canvas'

let dir = ''
test.beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'plein-e2e-continue-'))
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'smptebars=s=320x180:d=1:r=10',
    '-c:v',
    'libvpx-vp9',
    join(dir, 'retake.webm'),
  ])
  for (const [name, color, duration] of [
    ['before.webm', 'red', '1.6'],
    ['after.webm', 'green', '2.4'],
  ])
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=160x240:d=${duration}:r=10`,
      '-c:v',
      'libvpx-vp9',
      '-deadline',
      'realtime',
      join(dir, name!),
    ])
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=160x240',
    '-frames:v',
    '1',
    join(dir, 'reference.png'),
  ])
})

test.afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const params = (page: Page, id: string) =>
  page.evaluate((id) => window.__plein.engine.doc.get(id)?.params ?? {}, id)

test(
  '取帧续镜：从尾帧接出下一个镜头，记下父视频；父镜头重生成后一键换新首帧',
  { tag: '@core' },
  async ({ page, request }) => {
    await newProject(page)
    await addNode(page, '生成视频')
    const generator = page.getByTestId('generator')
    // 编辑器固定在卡片下方，先把它移进窗口再点里面的控件
    await revealGenerator(page)
    await generator.locator('textarea').first().fill('雨夜天台，她走到栏杆边')
    await clickRun(page)
    const [parent] = (await elements(page)).filter((e) => e.kind === 'node')
    await waitNode(page, parent!.id)

    await generator.getByRole('button', { name: '续镜' }).click()
    await expect(page.getByRole('button', { name: /从尾帧续/ })).toBeVisible()

    await page.getByRole('button', { name: /从尾帧续/ }).click()
    await expect(page.locator('.ui-toast')).toContainText('接出下一个镜头')

    const next = (await elements(page)).find((e) => e.name?.endsWith('· 续镜'))!
    expect(next).toBeTruthy()
    const p = await params(page, next.id)
    expect(p.mode).toBe('image')
    expect(p.continuesFrom).toMatchObject({ elementId: parent!.id, last: true })
    // 首帧是抽出来的那张图，连在「图片」输入上
    const [edge] = await edgesInto(page, next.id)
    expect(edge?.[2]).toBe('images')
    const frame = (await elements(page)).find((e) => e.id === edge![0])!
    expect(frame.kind).toBe('image')

    const continued = page.getByTestId('continued-from')
    // 编辑器固定在卡片下方，先把它移进窗口再点里面的控件
    await revealGenerator(page)
    await expect(continued).toContainText('续自')
    await expect(continued).toContainText('尾帧')
    await zoomTo(page, [parent!.id, frame.id, next.id])

    // 点「续自」回到上一个镜头
    await continued.getByRole('button').first().click()
    await expect
      .poll(() => page.evaluate(() => window.__plein.engine.selection.values()))
      .toEqual([parent!.id])

    // 上一个镜头重新生成出了不同的画面（mock 每次给同一段视频，这里换成另一段并采用它）
    const clip = join(dir, 'retake.webm')
    const uploaded = await request.post('/api/assets', {
      headers: { 'content-type': 'video/webm', 'x-file-name': 'retake.webm' },
      data: readFileSync(clip),
    })
    const retake = ((await uploaded.json()) as { id: string }).id
    // 上一个镜头重拍出另一段画面并采用它（与真实运行写完候选、采用新结果一致）
    await addResults(page, parent!.id, [
      {
        id: 'retake',
        port: 'video',
        runId: 'retake',
        at: Date.now(),
        value: { type: 'video', assetId: retake, mime: 'video/webm' },
      },
    ])
    const oldFrame = await page.evaluate(
      (id) => window.__plein.engine.doc.get(id)?.assetId,
      frame.id,
    )
    await page.evaluate((id) => {
      const { engine } = window.__plein as unknown as {
        engine: { selection: { set(ids: string[]): void } }
      }
      engine.selection.set([id])
    }, next.id)
    await expect(continued).toContainText('首帧已旧')
    await page.mouse.move(700, 120)

    // 编辑器固定在卡片下方，先把它移进窗口再点里面的控件
    await revealGenerator(page)
    await continued.getByRole('button', { name: '换成新画面' }).click()
    await expect(page.locator('.ui-toast')).toContainText('已换成上一个镜头的新画面')
    await expect(continued).not.toContainText('首帧已旧')
    const refreshed = await page.evaluate(
      (id) => window.__plein.engine.doc.get(id)?.assetId,
      frame.id,
    )
    expect(refreshed).not.toBe(oldFrame)
    expect((await params(page, next.id)).continuesFrom).toMatchObject({ assetId: retake })
  },
)
