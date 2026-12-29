import { expect, test } from './fixtures'
import { solidPng } from '@plein/providers/testing'
import type { PresetChangeResult, PreparedInput } from '@plein/protocol'
import { newProject, waitEngine, waitSaved } from './canvas'

const MOCK = '/api/providers/plein/mock/config'

test.afterEach(async ({ request }) => {
  await request.put(MOCK, { data: { settings: { latencyMs: 0 } } })
})

test('从创意开始：同文案画风按选中图片生成主体和分镜，作品不依赖个人目录', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000)
  const create = async (title: string, red: number) => {
    const image = await request.post('/api/presets/images', {
      headers: { 'content-type': 'image/png' },
      data: Buffer.from(solidPng(96, 68, [red, 110, 179])),
    })
    expect(image.status()).toBe(201)
    const { id: assetId } = (await image.json()) as { id: string }
    const res = await request.post('/api/presets', {
      data: {
        action: 'create',
        content: { kind: 'style', template: '纸面留白，淡彩晕染', title, images: [assetId] },
      },
    })
    expect(res.status()).toBe(200)
    const saved = (await res.json()) as PresetChangeResult
    return {
      id: saved.id,
      revision: saved.presetEdits.find((p) => p.id === saved.id)!.revision,
      assetId,
    }
  }
  const blue = await create('蓝调水彩', 12)
  const pink = await create('粉调水彩', 210)
  await newProject(page)
  const main = page.locator('main.studio')
  await page.getByRole('button', { name: '故事', exact: true }).click()
  await main.getByRole('button', { name: /^更多画风/ }).click()
  const look = main.getByRole('radio', { name: '蓝调水彩', exact: true })
  await look.click()
  await expect(look).toHaveAttribute('aria-checked', 'true')
  await main.getByLabel('创意').fill('林晚在雨天领着小猫走回家')
  await main.getByRole('button', { name: '开始创作' }).click()
  await expect(main.getByRole('button', { name: '全部采用并生成视频' })).toBeVisible({
    timeout: 60_000,
  })
  for (const { id, revision } of [blue, pink]) {
    const res = await request.post('/api/presets', { data: { action: 'remove', id, revision } })
    expect(res.status()).toBe(200)
  }
  await page.getByRole('button', { name: '画布', exact: true }).click()
  await waitSaved(page)
  await page.reload()
  await waitEngine(page)
  const nodes = await page.evaluate(() =>
    [...window.__plein.engine.doc.elements()]
      .filter((el) => el.nodeType === 'plein/image')
      .map((el) => ({
        id: el.id,
        name: el.name,
        planImages: el.params?.planImages,
        shot: !!el.params?.source,
      })),
  )
  expect(nodes.some((n) => n.shot)).toBeTruthy()
  expect(nodes.some((n) => !n.shot)).toBeTruthy()
  for (const n of nodes) expect(n.planImages, n.name).toEqual({ style: [blue.assetId] })
  const canvas = await page.evaluate(() => location.hash.split('/').at(-1))
  const preview = await request.get(
    '/api/canvases/' + canvas + '/nodes/' + nodes.find((n) => n.shot)!.id + '/input',
  )
  expect(preview.status()).toBe(200)
  const result = (await preview.json()) as PreparedInput
  expect(result.sent).toContainEqual(
    expect.objectContaining({ assetId: blue.assetId, origins: ['preset'] }),
  )
  expect(JSON.stringify(result)).not.toContain(pink.assetId)
})

test('只点按钮审稿：定一个是一个，重做在后台跑', { tag: '@core' }, async ({ page, request }) => {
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

  // 画面做好就停在全部画面上，顶上写着还有几个没定
  const cards = main.locator('.studio-card')
  const count = await cards.count()
  const tab = page.getByRole('button', { name: '画面', exact: true })
  await expect(tab).toHaveAttribute('aria-pressed', 'true')
  await expect(tab).toContainText(String(count))

  // 在卡片上直接定一个、重做一个，不用离开这一页
  await cards.first().getByRole('button', { name: '采用', exact: true }).click()
  await expect(cards.first().getByText('已确认')).toBeVisible()
  await request.put(MOCK, { data: { settings: { latencyMs: 4000 } } })
  await cards.nth(1).getByRole('button', { name: '重新生成' }).click()
  await expect(cards.nth(1).getByText('重新生成中')).toBeVisible()
  await expect(tab).toContainText(String(count - 2))

  // 定下的不等别人，先做成视频
  await guide.getByRole('button', { name: '为已确认的 1 个画面生成视频' }).click()
  await page.getByRole('button', { name: '开始生成', exact: true }).click()
  await expect(page.getByRole('button', { name: '视频', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(cards.first().getByText('生成中', { exact: true })).toBeVisible()
  await tab.click()

  // 重做好的回到没定的里面，点开看的是新的一版
  await expect(cards.nth(1).getByRole('img', { name: '待确认' })).toBeVisible({ timeout: 30_000 })
  await cards.nth(1).locator('.studio-card-media').click()
  const takes = main.locator('.studio-take')
  await expect(takes).toHaveCount(2)
  await expect(takes.first()).toHaveAttribute('aria-pressed', 'true')
  await main.getByRole('button', { name: '采用', exact: true }).click()

  // 定完自动看下一个；写一句要求再重做，也不用等
  const title = main.getByRole('heading', { level: 1 })
  await expect(title).toContainText('3')
  await main.getByLabel('修改要求').fill('天再暗一点')
  await main.getByRole('button', { name: '按要求重新生成' }).click()
  await expect(title).toContainText('4')
  await main.getByRole('button', { name: '全部镜头' }).click()
  await expect(cards.nth(2).getByText('重新生成中')).toBeVisible()

  // 其余一次定完
  await main.getByRole('button', { name: '全部采用', exact: true }).click()
  await expect(cards.nth(3).getByText('已确认')).toBeVisible()

  // 选几个一起改
  await main.getByRole('button', { name: '批量编辑' }).click()
  await cards.nth(3).locator('.studio-card-media').click()
  await cards.nth(4).locator('.studio-card-media').click()
  const batch = main.getByRole('complementary', { name: '批量编辑' })
  await expect(batch.getByRole('heading', { name: '已选 2 个镜头' })).toBeVisible()
  await batch.getByRole('button', { name: /^景别：/ }).click()
  await page.getByRole('button', { name: '特写', exact: true }).click()
  await main.getByRole('button', { name: '完成', exact: true }).click()

  // 打开一镜就能看到拍法；选的内容会进生成要求
  await cards.nth(3).locator('.studio-card-media').click()
  await expect(main.getByRole('button', { name: '景别：特写' })).toBeVisible()
  await main.getByRole('button', { name: /^光影：/ }).click()
  await page.getByRole('button', { name: '逆光', exact: true }).click()
  await expect(main.getByRole('button', { name: '光影：逆光' })).toBeVisible()
  await main.getByRole('button', { name: '摄影机：自动' }).click()
  await page.getByRole('radio', { name: '85mm', exact: true }).click()
  await page.getByRole('radio', { name: 'f/1.4', exact: true }).click()
  await page.getByRole('button', { name: /^应用到全部/ }).click()
  await main.getByText('完整提示词').click()
  await expect(
    main.getByText(/摄影：85mm 中长焦[^；]*，f\/1\.4 浅景深[^；]*；光影：逆光勾勒主体轮廓/),
  ).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(main.getByRole('button', { name: '摄影机：85mm · f/1.4' })).toBeVisible()

  // 对着已有画面换机位，结果是新的一版，原来的留着
  await main.getByRole('button', { name: '换机位' }).click()
  await expect(page.getByRole('button', { name: '生成新机位' })).toBeDisabled()
  await page.getByRole('button', { name: '左侧', exact: true }).click()
  await page.getByRole('button', { name: '生成新机位' }).click()
  await expect(takes).toHaveCount(2, { timeout: 30_000 })

  // 一段视频拆成几个分段，按时间写进提示词；删到只剩一段就恢复成连续镜头
  await page.getByRole('button', { name: '视频', exact: true }).click()
  await cards.first().locator('.studio-card-media').click()
  await main.getByRole('button', { name: '拆成分段' }).click()
  await main.getByLabel('分段 1 时长（秒）').fill('2')
  await main.getByLabel('分段 1 内容').fill('小猫探头')
  await main.getByLabel('分段 2 内容').fill('车门打开')
  await main.getByRole('combobox', { name: '分段 2 景别' }).click()
  await page.getByRole('option', { name: '特写' }).click()
  await main.getByText('完整提示词').click()
  await expect(main.getByText(/0–2 秒，.*小猫探头；切镜，2–\d+ 秒，特写：车门打开/)).toBeVisible()
  await main.getByRole('button', { name: '删除分段 2' }).click()
  await expect(main.getByRole('button', { name: '拆成分段' })).toBeVisible()
  await expect(main.getByLabel('动态描述')).toHaveValue(/小猫探头$/)
})
