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
