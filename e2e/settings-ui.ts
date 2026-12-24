import type { Page } from '@playwright/test'

/** 编辑画布时，设置收在右上角「更多」菜单里。 */
export async function openCanvasSettings(page: Page) {
  await page.getByRole('button', { name: '更多', exact: true }).click()
  await page.getByRole('menuitem', { name: '设置', exact: true }).click()
  return page.getByRole('dialog', { name: '设置', exact: true })
}
