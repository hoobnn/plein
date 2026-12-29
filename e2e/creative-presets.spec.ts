import type { PreparedInput, PresetChangeResult } from '@plein/protocol'
import { solidPng } from '@plein/providers/testing'
import { addNode, byName, clickElement, newProject, waitEngine, waitSaved } from './canvas'
import { expect, test, type Page } from './fixtures'

async function choose(page: Page, label: string, name: string | RegExp) {
  await page.getByRole('combobox', { name: label, exact: true }).click()
  await page.getByRole('option', { name, exact: typeof name === 'string' }).click()
}

test('画面设定存为组合，重新套用后参考图、静帧动作和负面替代都进入实际输入', async ({
  page,
  request,
}) => {
  await newProject(page)
  await addNode(page, '生成图片')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const prompt = page.getByTestId('generator').getByRole('textbox', { name: '提示词', exact: true })
  const { id } = await byName(page, '生成图片')
  const title = '雨中回望组合'
  const base = '陶艺师从工坊走出来'
  await prompt.fill(base)
  await button('画面设定与组合').click()
  await choose(page, '天气预设', '绵绵细雨')
  await choose(page, '人物动作预设', '停步回望')
  await choose(page, '负面提示词预设', '去除杂字')
  await button('存为组合').click()
  const editor = page.getByRole('dialog', { name: '新建创作参数组合' })
  await editor.getByLabel('预设名称').fill(title)
  await expect(editor.getByRole('combobox', { name: '组合天气' })).toHaveText('绵绵细雨')
  await choose(page, '组合画面构图', '三分留白')
  await editor.getByLabel('上传预设参考图').setInputFiles({
    name: '雨天.png',
    mimeType: 'image/png',
    buffer: Buffer.from(solidPng(80, 80, [30, 54, 210])),
  })
  const saved = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/presets' && res.request().method() === 'POST',
  )
  await button('保存预设').click()
  const result = (await (await saved).json()) as PresetChangeResult
  const item = result.presetEdits.find((p) => p.id === result.id)!
  expect(item.bundle?.picks).toMatchObject({
    weather: 'plein/weather-drizzle',
    action: 'plein/action-turn',
    negative: 'plein/negative-text',
    composition: 'plein/composition-thirds',
  })
  await expect(button('编辑「' + title + '」')).toBeVisible()
  await page
    .getByRole('dialog', { name: '设置', exact: true })
    .getByRole('button', { name: '关闭', exact: true })
    .click()
  await button('画面设定与组合').click()
  await button('清除画面设定').click()
  await choose(page, '选择创作参数组合', new RegExp('^' + title))
  await button('套用组合').click()
  await expect(page.getByRole('combobox', { name: '天气预设', exact: true })).toContainText(
    '绵绵细雨',
  )
  await button('完成').click()
  await expect(prompt).toHaveValue(base)
  await waitSaved(page)
  const removed = await request.post('/api/presets', {
    data: { action: 'remove', id: item.id, revision: item.revision },
  })
  expect(removed.status()).toBe(200)
  await page.reload()
  await waitEngine(page)
  await clickElement(page, id)
  const canvas = await page.evaluate(() => location.hash.split('/').at(-1))
  const res = await request.get('/api/canvases/' + canvas + '/nodes/' + id + '/input')
  const actual = (await res.json()) as PreparedInput
  expect(actual.status).toBe('ready')
  expect(actual.prompt).toContain('左侧三分线')
  expect(actual.prompt).toContain('细密雨丝')
  expect(actual.prompt).toContain('双脚前后分立')
  expect(actual.prompt).toContain('保持素净')
  expect(actual.prompt).not.toContain('漂浮字幕')
  expect(actual.sent).toContainEqual(
    expect.objectContaining({ assetId: item.images![0], origins: ['preset'] }),
  )
})

test('创作参数组合从创意传到分镜、视频时长与配音，单镜换天气保留构图', async ({ page }) => {
  test.setTimeout(90_000)
  await newProject(page)
  const main = page.locator('main.studio')
  await page.getByRole('button', { name: '故事', exact: true }).click()
  await choose(page, '选择创作参数组合', /^清晨街头纪实/)
  await main.getByRole('button', { name: '套用组合' }).click()
  await expect(main.getByText('上次套用 · 清晨街头纪实')).toBeVisible()
  await main.getByLabel('创意').fill('林晚在清晨领着小猫走回家')
  await main.getByRole('button', { name: '开始创作' }).click()
  await expect(main.getByRole('button', { name: '全部采用并生成视频' })).toBeVisible({
    timeout: 60_000,
  })
  const read = () =>
    page.evaluate(() => {
      const nodes = [...window.__plein.engine.doc.elements()]
      return {
        shots: nodes.find((el) => el.nodeType === 'plein/storyboard')?.params?.shots,
        videos: nodes
          .filter((el) => el.nodeType === 'plein/video' && el.params?.source)
          .map((el) => el.params),
        images: nodes
          .filter((el) => el.nodeType === 'plein/image' && el.params?.source)
          .map((el) => el.params),
      }
    })
  const state = await read()
  expect(state.shots).toContainEqual(
    expect.objectContaining({
      duration: 7,
      creative: expect.objectContaining({ speech: expect.objectContaining({ title: '纪实旁白' }) }),
    }),
  )
  expect(state.videos.length).toBeGreaterThan(0)
  for (const params of state.videos)
    expect(params).toMatchObject({
      duration: 7,
      aspectRatio: '16:9',
      creative: { composition: { title: '三分留白' }, timeOfDay: { title: '清晨' } },
    })
  await main.locator('.studio-card-media').first().click()
  await main.getByText(/^场景、人物与配音/).click()
  await choose(page, '天气预设', '晴朗通透')
  await expect
    .poll(
      async () =>
        (await read()).images.filter((p) => JSON.stringify(p?.creative).includes('晴朗通透'))
          .length,
    )
    .toBe(1)
  const before = await read()
  for (const params of before.images)
    expect(params).toMatchObject({ creative: { composition: { title: '三分留白' } } })

  // 已展开的分镜换组合，只改选中项。无需重新拆分或重新生成，一步撤销恢复单镜差异。
  await page.getByRole('button', { name: '故事', exact: true }).click()
  await choose(page, '选择创作参数组合', /^雨夜霓虹短剧/)
  await main.getByRole('button', { name: '套用组合' }).click()
  await expect(main.getByText('上次套用 · 雨夜霓虹短剧')).toBeVisible()
  const after = await read()
  expect(after.videos).toHaveLength(before.videos.length)
  for (const params of after.videos)
    expect(params).toMatchObject({
      duration: 3,
      aspectRatio: '9:16',
      creative: { composition: { title: '三分留白' }, weather: { title: '绵绵细雨' } },
    })
  await page.keyboard.press('ControlOrMeta+z')
  await expect(main.getByText('上次套用 · 清晨街头纪实')).toBeVisible()
  expect(await read()).toEqual(before)

  // 尚未生成视频时就能试听节奏并设置默认转场，后续精剪仍使用同一份序列。
  await page.getByRole('button', { name: '成片', exact: true }).click()
  await main.getByRole('button', { name: '成片设置' }).click()
  await expect(page.getByText('1 倍速 · 对白间隔 0.35 秒', { exact: true })).toBeVisible()
  await choose(page, '转场预设', /^柔和叠化/)
  await expect(page.getByText('默认转场时长 0.6 秒')).toBeVisible()
  await choose(page, '剪辑节奏预设', /^轻快短剪/)
  await expect(page.getByText('1.1 倍速 · 对白间隔 0.12 秒', { exact: true })).toBeVisible()
  expect(
    await page.evaluate(
      () =>
        [...window.__plein.engine.doc.elements()].find((el) => el.nodeType === 'plein/sequence')
          ?.params,
    ),
  ).toMatchObject({
    transition: '叠化',
    transitionDuration: 0.6,
    studioPacing: { speed: 1.1, lineGap: 0.12 },
  })
})

test('画布配音预设改变语气和语速，取消选用后保留原台词', async ({ page }) => {
  await newProject(page)
  await addNode(page, '配音')
  const text = page.getByTestId('generator').getByRole('textbox', { name: '提示词', exact: true })
  const words = '雨停了，我们一起回去吧。'
  await text.fill(words)
  await choose(page, '配音风格预设', /^温柔讲述/)
  const { id } = await byName(page, '配音')
  const voice = () => page.evaluate((id) => window.__plein.engine.doc.get(id)?.params, id)
  expect(await voice()).toMatchObject({
    text: words,
    speed: 0.92,
    instruction: expect.stringContaining('气息松弛'),
  })
  await choose(page, '配音风格预设', '选择配音风格')
  expect(await voice()).toMatchObject({ text: words, speed: 1, instruction: '' })
})
