import { expect, test } from './fixtures'
import { clickElement, newProject, revealGenerator, waitEngine, waitNode } from './canvas'

test(
  '首次生成、采用及撤销刷新保持候选身份，窄屏长正文可完整阅读',
  { tag: '@core' },
  async ({ page, context }) => {
    await newProject(page)
    const config = '/api/providers/plein/mock/config'
    const original = await (await page.request.get(config)).json()
    const id = await page.evaluate(() =>
      window.__plein.addNode({
        type: 'plein/image',
        name: '首次待采用候选',
        params: { prompt: '透明水杯', model: 'plein/mock:image' },
        x: 400,
        y: 200,
      }),
    )
    try {
      expect(
        (
          await page.request.put(config, {
            data: { settings: { ...original.settings, latencyMs: 3000 } },
          })
        ).ok(),
      ).toBe(true)
      await clickElement(page, id)
      // 编辑器固定在卡片下方，先把它移进窗口再点生成
      await revealGenerator(page)
      const generator = page.getByTestId('generator')
      await generator.getByRole('button', { name: '生成', exact: true }).click()
      await expect(generator.getByRole('button', { name: '取消', exact: true })).toBeEnabled()
      await generator.getByRole('textbox', { name: '提示词', exact: true }).fill('改为陶瓷水杯')
      await waitNode(page, id)
      const adopted = () => page.evaluate((id) => window.__plein.engine.doc.get(id)?.adopted, id)
      await expect.poll(adopted).toBeNull()
      await expect(page.locator('.plein-node-status')).toHaveText('待采用')
      await expect(
        page.locator('.plein-node').getByText('1 个候选待采用，当前没有生效的结果'),
      ).toBeVisible()
      await page
        .locator('.plein-node')
        .screenshot({ path: test.info().outputPath('held-first-candidate.png') })
      const open = () => page.getByRole('button', { name: '查看待采用候选', exact: true }).click()
      await open()
      const viewer = page.getByRole('dialog', { name: '查看「首次待采用候选」', exact: true })
      await viewer.getByRole('button', { name: '采用此候选', exact: true }).click()
      const chosen = await adopted()
      expect(typeof chosen).toBe('string')
      await viewer.getByRole('button', { name: '关闭', exact: true }).click()
      await page.getByRole('button', { name: '撤销', exact: true }).click()
      await expect.poll(adopted).toBeNull()
      await page.reload()
      await waitEngine(page)
      await expect.poll(adopted).toBeNull()
      await open()
      await expect(viewer.getByRole('button', { name: '采用此候选', exact: true })).toBeEnabled()
      await viewer.getByRole('button', { name: '采用此候选', exact: true }).click()
      await expect.poll(adopted).toBe(chosen)
      await viewer.getByRole('button', { name: '关闭', exact: true }).click()
      await page.getByRole('button', { name: '撤销', exact: true }).click()
      await expect.poll(adopted).toBeNull()

      // 真实剪贴板跨画布保留待采用状态；连线不能让下游隐式使用候选。
      await context.grantPermissions(['clipboard-read', 'clipboard-write'])
      await page.evaluate((id) => window.__plein.engine.selection.set([id]), id)
      await page.keyboard.press('ControlOrMeta+c')
      await newProject(page)
      await page.keyboard.press('ControlOrMeta+v')
      const copied = () =>
        page.evaluate(() =>
          [...window.__plein.engine.doc.elements()].find((el) => el.name === '首次待采用候选'),
        )
      await expect.poll(async () => (await copied())?.adopted).toBeNull()
      const source = (await copied())!
      expect(source.results?.[0]?.id).toBe(chosen)
      await expect(page.locator('.plein-node-status')).toHaveText('待采用')
      const downstream = await page.evaluate((source) => {
        const id = window.__plein.addNode({
          type: 'plein/image',
          name: '下游图片',
          params: { model: 'plein/mock:image', prompt: '保持参考素材' },
          x: 1000,
          y: 200,
        })
        window.__plein.connect([source, 'images'], [id, 'references'])
        window.__plein.engine.zoomToFit()
        return id
      }, source.id)
      await clickElement(page, downstream)
      // 编辑器固定在卡片下方，先把它移进窗口再操作里面的控件
      await revealGenerator(page)
      const preview = page.getByTestId('input-preview')
      await preview.getByRole('button', { name: /实际输入/ }).click()
      await expect(generator).toContainText('有候选待采用，请先查看并采用结果')
      await expect(generator.getByRole('button', { name: '生成', exact: true })).toBeDisabled()
      await generator.screenshot({ path: test.info().outputPath('held-upstream-input.png') })
      // 实际输入展开时盖在正文上，先收起再看参考素材
      await preview.getByRole('button', { name: /实际输入/ }).click()
      // 待采用的候选还没送进模型：不在参考素材清单里，「未送入」里写明原因并能定位到来源
      await generator.locator('summary', { hasText: '未送入' }).click()
      await expect(generator).toContainText('已连线，但还没有可用图片')
      await generator.getByRole('button', { name: '定位到画布', exact: true }).first().click()
      await page.getByRole('button', { name: '查看待采用候选', exact: true }).click()
      await viewer.getByRole('button', { name: '采用此候选', exact: true }).click()
      await viewer.getByRole('button', { name: '关闭', exact: true }).click()
      await page.evaluate(() => window.__plein.engine.zoomToFit())
      await clickElement(page, downstream)
      await expect(generator).not.toContainText('有候选待采用')
      await expect(generator.getByRole('button', { name: '生成', exact: true })).toBeEnabled()
      const canvas = /#\/c\/([^/?]+)/.exec(page.url())![1]
      const input = await (
        await page.request.get(`/api/canvases/${canvas}/nodes/${downstream}/input`)
      ).json()
      expect(input.inputs.references).toMatchObject([
        { type: 'image', assetId: source.results![0]!.value.assetId, source: source.id },
      ])
      const token = 'SceneDescription'.repeat(40)
      const longText = `${token}\n${'雨后镜头，保留完整正文。\n'.repeat(60)}保留结尾。`
      const textId = await page.evaluate((text) => {
        const id = window.__plein.addNode({
          type: 'plein/llm',
          name: '窄屏长文本候选',
          params: { model: 'plein/mock:chat', prompt: '雨后镜头' },
          x: 400,
          y: 600,
        })
        const element = window.__plein.engine.doc.mutable(id)! as {
          get(key: string): unknown
        }
        const ports = element.get('ports') as { outputs: { id: string }[] }
        // 晚返回、输入已改过的运行结果：只进候选，不自动采用
        window.__plein.doc.addResults(
          id,
          [
            {
              id: 'long-text-result',
              runId: 'long-text-run',
              port: ports.outputs[0]!.id,
              at: Date.now(),
              value: { type: 'text', text },
            },
          ],
          { adopt: false },
        )
        return id
      }, longText)
      await clickElement(page, textId)
      await page.getByRole('button', { name: '查看待采用候选', exact: true }).click()
      const textViewer = page.getByRole('dialog', { name: '查看「窄屏长文本候选」', exact: true })
      await page.setViewportSize({ width: 320, height: 700 })
      const text = textViewer.getByRole('textbox', { name: '候选正文', exact: true })
      await expect(text).toHaveText(longText)
      await expect
        .poll(() => text.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(0)
      await text.focus()
      await text.press('PageDown')
      await expect.poll(() => text.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
      expect(
        await page.evaluate((id) => window.__plein.engine.doc.get(id)?.adopted, textId),
      ).toBeNull()
      await expect(
        textViewer.getByRole('button', { name: '采用此候选', exact: true }),
      ).toBeVisible()
    } finally {
      await page.request.put(config, { data: { settings: original.settings } })
    }
  },
)
