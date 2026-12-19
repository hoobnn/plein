import { expect, test } from './fixtures'
import { addNode, elements, newProject, revealGenerator, waitEngine, waitNode } from './canvas'

test('同步方向限定写入目标，相关素材可用键盘全选并显示部分选中', async ({ page }) => {
  await newProject(page)
  await page.setViewportSize({ width: 1440, height: 820 })
  const ref = { provider: 'jimeng-canvas', target: '757b9115-a5b4-4ef3-8743-abfc13866bdd' }
  const row = {
    rowId: 'local/a',
    revision: 'a'.repeat(64),
    kind: 'text',
    state: 'conflict',
    localId: 'a',
    remoteId: 'b',
    local: { title: '本机标题', text: '本机台词' },
    remote: { title: '旧标题', text: '即梦台词' },
    changes: { title: 'local', text: 'conflict' },
    actions: ['resolve', 'merge-pull', 'merge-push', 'pull', 'push'],
  }
  const writes: unknown[] = []
  await page.route('**/external/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/preview')) return route.fulfill({ json: { ...ref, rows: [row] } })
    if (path.endsWith('/media/list'))
      return route.fulfill({
        json: ['镜头一', '镜头二'].map((title, index) => ({
          nodeId: 'b',
          assetId: String(index),
          title,
          kind: 'image',
        })),
      })
    if (path.endsWith('/apply')) {
      writes.push(route.request().postDataJSON())
      return route.fulfill({ status: 204 })
    }
    return route.fulfill({ json: [] })
  })
  await page.getByRole('button', { name: '线上画布同步' }).click()
  const panel = page.getByRole('dialog', { name: '线上画布同步' })
  await panel.getByLabel('线上项目链接或 ID').fill(ref.target)
  await panel.getByRole('button', { name: '读取差异' }).click()
  await panel.getByRole('combobox', { name: '同步方向' }).click()
  await page.getByRole('option', { name: '线上 → Plein' }).click()
  const result = panel.getByRole('region', { name: '合并结果预览' })
  await expect(result).toContainText('本机标题')
  await expect(result).toContainText('即梦台词')
  await expect(panel.getByRole('button', { name: '导出 Plein 素材' })).toHaveCount(0)
  await panel.getByRole('button', { name: '选择相关素材' }).click()
  const all = panel.getByRole('checkbox', { name: '全选相关素材（2）' })
  await all.focus()
  await page.keyboard.press('Space')
  await expect(panel.getByRole('button', { name: '导入所选素材（2）' })).toBeEnabled()
  await panel.getByRole('checkbox', { name: /镜头一/ }).uncheck()
  await expect(all).toHaveJSProperty('indeterminate', true)
  await panel.getByRole('button', { name: '合并到 Plein' }).click()
  await expect(panel.getByText('已完成「合并到 Plein」')).toBeVisible()
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({
    ...ref,
    rowId: row.rowId,
    revision: row.revision,
    action: 'merge-pull',
  })
})

test(
  '线上画布同步在宽屏与窄屏都可逐项比对，切换目标立即撤下旧操作',
  { tag: '@core' },
  async ({ page }) => {
    const ref = { provider: 'jimeng-canvas', target: '757b9115-a5b4-4ef3-8743-abfc13866bdd' }
    let previews = 0
    let writes = 0
    await page.route('**/external/*', (route) => {
      const op = new URL(route.request().url()).pathname.split('/').at(-1)
      if (op === 'preview') {
        previews++
        return route.fulfill({
          json: {
            ...ref,
            rows: [
              {
                rowId: 'local/one',
                revision: '1'.repeat(64),
                kind: 'text',
                state: 'conflict',
                localId: 'one',
                remoteId: 'two',
                local: { title: '序章', text: 'Plein 版本' },
                remote: { title: '序章', text: '即梦版本' },
                actions: ['pull', 'push', 'unlink'],
              },
            ],
          },
        })
      }
      if (op === 'apply') writes++
      return route.fulfill({ json: [] })
    })
    await newProject(page)
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 800 })
      if (width < 1024) {
        await page.getByRole('button', { name: '画布工具' }).click()
        await page.getByRole('menuitem', { name: '线上画布同步' }).click()
      } else await page.getByRole('button', { name: '线上画布同步' }).click()
      const popup = page.getByRole('dialog', { name: '线上画布同步' })
      const target = popup.getByLabel('线上项目链接或 ID')
      await target.fill(ref.target)
      await target.press('Enter')
      await expect(popup.getByText('即梦版本', { exact: true })).toBeVisible()
      const remoteLink = popup.getByRole('link', { name: '打开线上画布' })
      await expect(remoteLink).toHaveAttribute(
        'href',
        'https://jimeng.jianying.com/ai-tool/ai-canvas/' + ref.target,
      )
      await expect(popup.getByRole('button', { name: '用线上版本更新 Plein' })).toBeEnabled()
      expect(await popup.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await target.fill('other')
      await expect(remoteLink).toHaveCount(0)
      await expect(popup.getByRole('button', { name: '用线上版本更新 Plein' })).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(popup).toHaveCount(0)
    }
    expect(previews).toBe(3)
    expect(writes).toBe(0)
  },
)

test(
  '短剧差异按正文和状态筛选，定位真实节点并记住这张画布已确认的项目',
  { tag: '@core' },
  async ({ page }) => {
    await newProject(page)
    const { shot, outline } = await page.evaluate(() => {
      const shot = window.__plein.addNode({
        type: 'plein/text',
        name: '开场分镜',
        params: { text: '雪夜进站' },
        x: 3600,
        y: 2400,
      })
      const outline = window.__plein.addNode({
        type: 'plein/text',
        name: '大纲',
        params: { text: '定稿' },
        x: 0,
        y: 0,
      })
      window.__plein.engine.selection.set([outline])
      return { shot, outline }
    })
    const ref = { provider: 'jimeng-novel', target: '9876543210123456789/1000' }
    const operations: string[] = []
    await page.route('**/external/**', (route) => {
      const path = new URL(route.request().url()).pathname.split('/external/')[1]!
      if (path === 'targets') return route.fulfill({ json: [] })
      operations.push(path)
      if (path !== 'preview')
        return route.fulfill({ status: 405, json: { message: '意外的外部操作' } })
      expect(route.request().postDataJSON()).toMatchObject({
        provider: ref.provider,
        target: '1000',
      })
      return route.fulfill({
        json: {
          ...ref,
          rows: [
            {
              rowId: 'outline',
              revision: '1'.repeat(64),
              kind: 'text',
              state: 'synced',
              localId: outline,
              remoteId: 'node-outline',
              local: { title: '大纲', text: '定稿' },
              remote: { title: '大纲', text: '定稿' },
              actions: ['unlink'],
            },
            {
              rowId: 'shot',
              revision: '2'.repeat(64),
              kind: 'text',
              state: 'conflict',
              localId: shot,
              remoteId: 'node-shot',
              local: { title: '开场分镜', text: '雪夜进站' },
              remote: { title: '开场分镜', text: '昼间进站' },
              actions: ['pull', 'push', 'unlink'],
            },
            {
              rowId: 'station',
              revision: '3'.repeat(64),
              kind: 'text',
              state: 'remote-only',
              localId: null,
              remoteId: 'node-station',
              local: null,
              remote: { title: '场记', text: '雪夜空镜' },
              actions: ['pull'],
            },
          ],
        },
      })
    })
    const open = page.getByRole('button', { name: '线上画布同步' })
    const dialog = page.getByRole('dialog', { name: '线上画布同步' })
    const project = dialog.getByLabel('线上项目链接或 ID')
    await open.click()
    await dialog.getByRole('combobox', { name: '同步渠道' }).click()
    await page.getByRole('option', { name: '即梦短剧画布' }).click()
    await project.fill('1000')
    await dialog.getByRole('button', { name: '读取差异' }).click()
    const nav = dialog.getByRole('navigation', { name: '同步节点' })
    await expect(nav.getByRole('button')).toHaveCount(3)
    const remoteLink = dialog.getByRole('link', { name: '打开线上画布' })
    await expect(remoteLink).toHaveAttribute(
      'href',
      'https://jimeng.jianying.com/novel/detail/canvas?projectId=1000',
    )
    await expect(remoteLink).toHaveAttribute('target', '_blank')
    await expect(remoteLink).toHaveAttribute('rel', /noopener/)
    await dialog.getByRole('searchbox', { name: '查找同步节点' }).fill('雪夜')
    await expect(nav.getByRole('button')).toHaveCount(2)
    await expect(nav.getByRole('button', { name: /大纲/ })).toHaveCount(0)
    await dialog.getByRole('combobox', { name: '同步状态' }).click()
    await page.getByRole('option', { name: /双方均有修改/ }).click()
    await expect(nav.getByRole('button')).toHaveCount(1)
    await expect(nav.getByRole('button', { name: /开场分镜/ })).toBeVisible()
    await expect(dialog.getByRole('region', { name: '线上', exact: true })).toContainText(
      '昼间进站',
    )
    await dialog.getByRole('button', { name: '定位到画布' }).click()
    await expect(dialog).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => window.__plein.engine.selection.values()))
      .toEqual([shot])
    expect(await page.evaluate((id) => window.__plein.engine.doc.get(id)?.params?.text, shot)).toBe(
      '雪夜进站',
    )

    await page.reload()
    await waitEngine(page)
    await open.click()
    await expect(dialog.getByRole('combobox', { name: '同步渠道' })).toHaveText('即梦短剧画布')
    await expect(project).toHaveValue(ref.target)
    await expect(dialog.getByRole('button', { name: '读取差异' })).toBeEnabled()
    await expect(nav).toHaveCount(0)
    await expect(remoteLink).toHaveCount(0)
    expect(operations).toEqual(['preview'])
  },
)

test(
  '全能画布可以从空白项目导出一个 Plein 媒体，新节点按发布回执定位',
  { tag: '@core' },
  async ({ page }) => {
    const ref = { provider: 'jimeng-canvas', target: 'ca957611-53f3-4264-b224-158a213c30ec' }
    const localAssetId = 'a'.repeat(64)
    let published: unknown
    await page.route('**/api/assets?kind=image', (route) =>
      route.fulfill({
        json: {
          items: [{ id: localAssetId, kind: 'image', name: '封面定稿' }],
          nextCursor: null,
        },
      }),
    )
    await page.route('**/external/**', (route) => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/preview'))
        return route.fulfill({
          json: {
            ...ref,
            rows: published
              ? [
                  {
                    rowId: 'cover-row',
                    kind: 'image',
                    state: 'remote-only',
                    revision: '2'.repeat(64),
                    localId: null,
                    local: null,
                    remoteId: 'node_cover',
                    remote: { title: '封面定稿', text: '' },
                    actions: ['pull'],
                  },
                ]
              : [],
          },
        })
      if (path.endsWith('/media/publish')) {
        published = route.request().postDataJSON()
        return route.fulfill({ json: { nodeId: 'node_cover', assetId: 'resource_cover' } })
      }
      return route.fulfill({ json: [] })
    })
    await newProject(page)
    await page.getByRole('button', { name: '线上画布同步' }).click()
    const dialog = page.getByRole('dialog', { name: '线上画布同步' })
    await dialog.getByLabel('线上项目链接或 ID').fill(ref.target)
    await dialog.getByRole('button', { name: '读取差异' }).click()
    await dialog.getByRole('button', { name: '导出 Plein 素材' }).click()
    await dialog.getByRole('combobox', { name: 'Plein 素材' }).click()
    await page.getByRole('option', { name: /封面定稿/ }).click()
    await dialog.getByRole('button', { name: '保存到线上画布' }).click()
    await expect(dialog.getByRole('status')).toHaveText('素材已保存到线上节点 node_cover')
    await expect(dialog.getByRole('region', { name: '节点差异' })).toContainText('封面定稿')
    expect(published).toEqual({ ...ref, localAssetId })
  },
)

test('生成图片后直接上传到指定短剧空间，保留项目选片', async ({ page }) => {
  const writes: unknown[] = []
  const target = '0/1234567890123456789'
  await page.route('**/external/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/spaces'))
      return route.fulfill({ json: [{ id: '0', title: '个人空间', current: true }] })
    if (path.endsWith('/projects'))
      return route.fulfill({
        json: route.request().postDataJSON().space === '0' ? [{ id: target, title: '第一集' }] : [],
      })
    if (path.endsWith('/media/receipts')) return route.fulfill({ json: [] })
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { scope: 'space', teamId: '0', assetId: '801' } })
  })
  await newProject(page)
  await addNode(page, '生成图片')
  const generator = page.getByTestId('generator')
  await generator.locator('textarea').first().fill('雪夜的站台')
  const generate = generator.getByRole('button', { name: '生成', exact: true })
  await revealGenerator(page, generate)
  await generate.click()
  const image = (await elements(page)).find((e) => e.kind === 'node')!
  await waitNode(page, image.id)
  const localAssetId = await page.evaluate(
    (id) => window.__plein.engine.doc.get(id)?.results?.[0]?.value.assetId,
    image.id,
  )
  expect(localAssetId).toMatch(/^[a-f0-9]{64}$/)
  await generator.getByRole('button', { name: '上传到线上画布' }).click()
  const choose = async (name: string, value: string) => {
    await page.getByRole('combobox', { name }).click()
    await page.getByRole('option', { name: value }).click()
  }
  await choose('同步渠道', '即梦短剧画布')
  await choose('短剧空间', '个人空间')
  await choose('目标项目', '第一集')
  await page.getByRole('button', { name: '上传到短剧空间' }).click()
  await expect(generator.getByRole('button', { name: /上传到即梦短剧画布/ })).toBeEnabled()
  expect(writes).toEqual([{ provider: 'jimeng-novel', target, localAssetId }])
})
