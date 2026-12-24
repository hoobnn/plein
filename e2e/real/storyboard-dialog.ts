import { expect, type Locator } from '@playwright/test'

/** 旧分镜编辑器的操作。编辑器已删除，发布样例改走「镜头」页后连同本文件一起删掉。 */
export async function clickStoryboardAction(dialog: Locator, name: string | RegExp) {
  await expect(dialog.getByRole('toolbar', { name: '分镜批量操作' })).toBeVisible()
  const menu = dialog.page().getByRole('menu', { name: '更多分镜操作', exact: true })
  if (!(await menu.isVisible()))
    await dialog.getByRole('button', { name: '更多分镜操作', exact: true }).click()
  await menu.getByRole('menuitem', { name, exact: true }).click()
}

export async function showStoryboardCards(dialog: Locator) {
  await dialog.getByRole('button', { name: '详细卡片', exact: true }).click()
  await expect(dialog.getByRole('article').first()).toBeVisible()
}
