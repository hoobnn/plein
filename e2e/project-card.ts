import type { Locator } from '@playwright/test'

/** 首页项目的操作收在卡片右下的「更多操作」菜单里。 */
export async function cardAction(card: Locator, name: string) {
  await card.getByRole('button', { name: '更多操作', exact: true }).click()
  await card.page().getByRole('menuitem', { name, exact: true }).click()
}
