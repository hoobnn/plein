import { expect, test } from './fixtures'
import { newProject, waitEngine } from './canvas'

test('在故事页写剧本，刷新后正文还在', { tag: '@core' }, async ({ page }) => {
  await newProject(page)
  await page.getByRole('button', { name: '故事', exact: true }).click()
  const editor = page.locator('main.studio .cm-content')
  await page.getByRole('button', { name: '使用已有剧本' }).click()
  await editor.click()
  await page.keyboard.insertText('# 清晨\n\n甲：早上好。')
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          [...window.__plein.engine.doc.elements()].filter(
            (e) => e.params?.documentType === 'script',
          ).length,
      ),
    )
    .toBe(1)
  await page.getByRole('button', { name: '画布', exact: true }).click()
  await page.reload()
  await waitEngine(page)
  await page.getByRole('button', { name: '故事', exact: true }).click()
  await expect(editor).toContainText('早上好。')
})

test('同一画布的第二份剧本也能拆分镜头', async ({ page }) => {
  await newProject(page)
  await page.getByRole('button', { name: '故事', exact: true }).click()
  const main = page.locator('main.studio')
  const guide = main.getByRole('region', { name: '创作进度' })
  const editor = main.locator('.cm-content')
  await page.getByRole('button', { name: '使用已有剧本' }).click()
  await expect(guide.getByRole('button', { name: '拆分镜头' })).toBeDisabled()
  await editor.click()
  await page.keyboard.insertText('# 第一集\n\n甲推开门。')
  await guide.getByRole('button', { name: '拆分镜头' }).click()
  await expect(guide.getByRole('button', { name: '生成全部画面' })).toBeVisible({ timeout: 30_000 })

  await page.getByRole('button', { name: '故事', exact: true }).click()
  await main.getByRole('button', { name: '新建剧本' }).click()
  await editor.click()
  await page.keyboard.insertText('# 第二集\n\n乙走进来。')
  const count = () =>
    page.evaluate(
      () =>
        [...window.__plein.engine.doc.elements()].filter(
          (el) => el.nodeType === 'plein/storyboard' && (el.params?.shots as unknown[])?.length,
        ).length,
    )
  expect(await count()).toBe(1)
  await main
    .getByRole('complementary', { name: '拆分镜头' })
    .getByRole('button', { name: '拆分镜头' })
    .click()
  await expect.poll(count, { timeout: 30_000 }).toBe(2)
})
