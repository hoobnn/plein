import { expect, test } from './fixtures'
import { newProject, waitEngine, zoomTo, centerOf } from './canvas'

test('剧本创作支持 Markdown 编辑、分栏预览、导出与重载', { tag: '@core' }, async ({ page }) => {
  await newProject(page)
  await page.getByRole('button', { name: '新建剧本', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '剧本创作' })).toBeVisible()
  const editor = page.locator('.script-source .cm-content')
  await expect(editor).toBeFocused()
  await page.keyboard.insertText(
    '# 清晨\n\n## 车站\n\n**甲**：早上好。\n\n- [ ] 试音\n\n[^a]: 备注\n',
  )
  await expect(page.getByRole('heading', { name: '清晨', exact: true })).toBeVisible()
  await expect(page.getByText('1 场')).toBeVisible()
  await page.getByRole('button', { name: '预览' }).click()
  await expect(page.getByRole('region', { name: '剧本预览' })).toContainText('早上好。')
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出 Markdown' }).click()
  const file = await download
  expect(file.suggestedFilename()).toBe('清晨.md')
  expect(file.createReadStream()).toBeTruthy()
  await page.getByRole('button', { name: '编辑' }).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('### 夜晚')
  await page.getByRole('button', { name: '关闭' }).click()
  await page.reload()
  await waitEngine(page)
  const scripts = await page.evaluate(() =>
    [...window.__plein.engine.doc.elements()].filter((e) => e.params?.documentType === 'script'),
  )
  expect(scripts).toHaveLength(1)
  await zoomTo(page, [scripts[0]!.id])
  const at = await centerOf(page, scripts[0]!.id)
  await page.mouse.dblclick(at.x, at.y)
  await expect(page.getByRole('dialog', { name: '剧本创作' })).toBeVisible()
  await expect(page.locator('.script-source .cm-content')).toContainText('夜晚')
})
