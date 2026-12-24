import type { Page } from '@playwright/test'

/** 编辑画布时，资产库收在右上角「更多」菜单里。 */
export async function openLibraryPanel(page: Page) {
  await page.getByRole('button', { name: '更多', exact: true }).click()
  await page.getByRole('menuitem', { name: '资产库', exact: true }).click()
  return page.getByRole('dialog', { name: '资产库', exact: true })
}
