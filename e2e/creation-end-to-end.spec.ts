import { expect, test } from './fixtures'
import { newProject } from './canvas'

const MOCK = '/api/providers/plein/mock/config'

test.afterEach(async ({ request }) => {
  await request.put(MOCK, { data: { settings: { failWith: 'none' } } })
})

test('说一句想法，只点大按钮就做完一部片子', { tag: '@core' }, async ({ page, request }) => {
  test.setTimeout(180_000)
  await newProject(page)
  const main = page.locator('main.studio')
  const guide = main.getByRole('region', { name: '创作进度' })
  await page.getByRole('button', { name: '故事', exact: true }).click()

  await main.getByLabel('创意').fill('小猫第一次坐地铁')
  await main.getByRole('button', { name: '开始创作' }).click()
  // 写故事、分镜头、画画面自己往下走，做视频前停下来
  const animate = guide.getByRole('button', { name: '全部采用并生成视频' })
  await expect(animate).toBeVisible({ timeout: 60_000 })

  // 平台出错时说人话，修好后再点一次就能接着做
  await request.put(MOCK, { data: { settings: { failWith: 'auth' } } })
  await animate.click()
  await page.getByRole('button', { name: '开始生成', exact: true }).click()
  await expect(guide.getByRole('status')).toContainText('密钥无效', { timeout: 40_000 })
  await request.put(MOCK, { data: { settings: { failWith: 'none' } } })
  // 字幕烧录依赖宿主 ffmpeg 的字库，另有专项用例；这里只验流程走得通
  await page.getByRole('button', { name: '成片', exact: true }).click()
  await main.getByRole('button', { name: '字幕：开' }).click()
  await guide.getByRole('button', { name: '重试' }).click()
  await page.getByRole('button', { name: '开始生成', exact: true }).click()

  await expect(guide.getByRole('status')).toHaveText('成片已完成', { timeout: 90_000 })
  await expect(guide.getByText('下载成片')).toBeVisible()
})
