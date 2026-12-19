import { expect, test } from './fixtures'

test.describe('本机数据安全', { tag: '@core' }, () => {
  test('本机数据页显示空间、备份状态并能创建恢复副本', async ({ page }, testInfo) => {
    await page.goto('/')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('button', { name: '数据与备份', exact: true }).click()
    await expect(settings.getByText(/自动备份/).first()).toBeVisible()
    await settings.getByRole('button', { name: '立即备份', exact: true }).click()
    await expect(
      settings.getByRole('button', { name: '恢复副本', exact: true }).first(),
    ).toBeVisible()
    await settings.screenshot({ path: testInfo.outputPath('data-maintenance.png') })
    await settings.getByRole('button', { name: '恢复副本', exact: true }).first().click()
    // 等明确的成功状态：完整性校验通过 + 恢复到的目录路径，而不是按钮文案本身
    await expect(settings.getByText('完整性校验通过，已恢复到新目录')).toBeVisible({
      timeout: 30_000,
    })
    await expect(settings.getByText('已恢复到：')).toBeVisible()
    // 新增备份后仅勾选最近两份，避免影响同一 worker 里先前生成的备份。
    await settings.getByRole('button', { name: '立即备份', exact: true }).click()
    await settings.getByRole('button', { name: '清理备份', exact: true }).click()
    const choices = settings.getByRole('checkbox', { name: /选择 .* 的备份/ })
    await choices.nth(0).click()
    await choices.nth(1).click()
    const before = await choices.count()
    await settings.getByRole('button', { name: '删除所选（2）' }).click()
    const confirm = page.getByRole('dialog', { name: '删除选中的 2 份备份？' })
    await expect(confirm.getByRole('button', { name: '取消' })).toBeFocused()
    await confirm.getByRole('button', { name: '确认删除' }).click()
    await expect(settings.getByText(/已删除 2 份备份/)).toBeVisible()
    await expect(settings.getByRole('button', { name: '恢复副本', exact: true })).toHaveCount(
      before - 2,
    )
  })
})
