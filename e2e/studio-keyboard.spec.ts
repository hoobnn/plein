import { expect, test } from './fixtures'
import { newProject } from './canvas'

test('镜头和精剪只用键盘也能改', { tag: '@core' }, async ({ page }) => {
  test.setTimeout(180_000)
  await newProject(page)
  const main = page.locator('main.studio')
  const guide = main.getByRole('region', { name: '创作进度' })
  await page.getByRole('button', { name: '故事', exact: true }).click()
  await main.getByLabel('创意').fill('小猫第一次坐地铁')
  await main.getByRole('button', { name: '开始创作' }).click()
  await expect(guide.getByRole('button', { name: '全部采用并生成视频' })).toBeVisible({
    timeout: 60_000,
  })
  await page.getByRole('button', { name: '画面', exact: true }).click()
  await main.locator('.studio-card-media').first().click()

  const rows = main.locator('.studio-shot-row')
  const count = await rows.count()
  expect(count).toBeGreaterThan(2)

  // 全选再删只动镜头，画布上看不见的内容不受影响，撤销能整批找回
  await rows.first().click()
  await page.keyboard.press('ControlOrMeta+a')
  const batch = main.getByRole('complementary', { name: '批量编辑' })
  await expect(batch.getByRole('heading', { name: `已选 ${count} 个镜头` })).toBeVisible()
  await batch.getByLabel('时长（秒）').fill('3')
  await batch.getByLabel('时长（秒）').press('Enter')
  await expect(rows.filter({ hasText: '3 秒' })).toHaveCount(count)
  await page.keyboard.press('Escape')
  await expect(batch).toBeHidden()

  await rows.first().click()
  await page.keyboard.press('Shift+ArrowDown')
  await expect(batch.getByRole('heading', { name: '已选 2 个镜头' })).toBeVisible()
  await page.keyboard.press('Backspace')
  await expect(rows).toHaveCount(count - 2)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(rows).toHaveCount(count)

  // 复制、挪动
  await rows.first().click()
  await page.keyboard.press('ControlOrMeta+d')
  await expect(rows).toHaveCount(count + 1)
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true')
  await page.keyboard.press('Alt+ArrowDown')
  await expect(rows.nth(2)).toHaveAttribute('aria-current', 'true')
  await page.keyboard.press('Backspace')
  await expect(rows).toHaveCount(count)

  // 拖动：线画在哪条缝，松手就落在哪条缝
  const names = () => rows.locator('.text-sm').allTextContents()
  const drag = async (from: number, to: number, half: 'top' | 'bottom') => {
    const a = (await rows.nth(from).boundingBox())!
    const b = (await rows.nth(to).boundingBox())!
    await page.mouse.move(a.x + 40, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(a.x + 44, a.y + a.height / 2 + 6, { steps: 3 })
    const y = b.y + b.height * (half === 'top' ? 0.25 : 0.75)
    await page.mouse.move(b.x + 60, y, { steps: 6 })
    // 进入新的一行后再动一下，浏览器才派发 dragover
    await page.mouse.move(b.x + 64, y)
  }
  const before = await names()
  const marker = main.locator('.studio-shot-item[data-drop]')
  await drag(0, 2, 'top')
  await expect(marker).toHaveAttribute('data-drop', 'before')
  await page.mouse.up()
  await expect.poll(names).toEqual([before[1], before[0], ...before.slice(2)])
  await drag(1, 0, 'top')
  await page.mouse.up()
  await expect.poll(names).toEqual(before)
  await drag(0, 2, 'bottom')
  await expect(marker).toHaveAttribute('data-drop', 'after')
  await page.mouse.up()
  await expect.poll(names).toEqual([before[1], before[2], before[0], ...before.slice(3)])
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(names).toEqual(before)
  await drag(0, 1, 'top')
  await expect(marker).toHaveCount(0)
  await page.mouse.up()
  await expect.poll(names).toEqual(before)

  // 多选后抓住其中一镜，整组一起走
  await rows.first().click()
  await page.keyboard.press('Shift+ArrowDown')
  await drag(0, 3, 'bottom')
  await page.mouse.up()
  await expect.poll(names).toEqual([before[2], before[3], before[0], before[1], ...before.slice(4)])
  await page.keyboard.press('Alt+ArrowUp')
  await expect.poll(names).toEqual([before[2], before[0], before[1], before[3], ...before.slice(4)])
  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(names).toEqual(before)
  await page.keyboard.press('Escape')

  // 把文件拖到不能放的地方，浏览器不会离开页面去打开它
  const left = await main.evaluate((el) => {
    const data = new DataTransfer()
    data.items.add(new File(['x'], 'a.png', { type: 'image/png' }))
    const init = { dataTransfer: data, bubbles: true, cancelable: true }
    return [new DragEvent('dragover', init), new DragEvent('drop', init)].map((event) =>
      el.dispatchEvent(event),
    )
  })
  expect(left).toEqual([false, false])

  // 重做，对比，回到旧的一版并采用
  await rows.first().click()
  await page.keyboard.press('ControlOrMeta+Enter')
  const takes = main.locator('.studio-take')
  // 审稿时交出去重做就去看下一镜，回头再看新的一版
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true')
  await rows.first().click()
  await expect(takes).toHaveCount(2, { timeout: 40_000 })
  await expect(takes.first()).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(takes.nth(1)).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('c')
  await expect(main.locator('.studio-compare figure')).toHaveCount(2)
  await page.keyboard.press('Enter')
  await rows.first().click()
  await expect(takes.nth(1).locator('.studio-using')).toBeVisible()

  // 全部做成视频后精剪：剪开、去掉、放回
  await guide.getByRole('button', { name: '全部采用并生成视频' }).click()
  await page.getByRole('button', { name: '开始生成', exact: true }).click()
  await page.getByRole('button', { name: '成片', exact: true }).click()
  const stop = guide.getByRole('button', { name: '暂停' })
  if (await stop.isVisible()) await stop.click()
  await expect(main.locator('.studio-reel-still')).toHaveCount(0, { timeout: 60_000 })
  await main.getByRole('button', { name: '精剪' }).click()
  const editor = page.getByRole('dialog', { name: '精剪' })
  const clips = editor.locator('.seq-clip')
  await expect(clips).toHaveCount(count)
  await expect(editor.getByLabel('镜头定位暂不可用')).toHaveCount(0)
  await page.keyboard.press('Home')
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight')
  await page.keyboard.press('s')
  await expect(clips).toHaveCount(count + 1)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(clips).toHaveCount(count)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Backspace')
  await expect(clips).toHaveCount(count - 1)
  await editor.getByRole('button', { name: '恢复已移除的 1 个镜头' }).click()
  await expect(clips).toHaveCount(count)
})
