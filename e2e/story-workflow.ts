import { expect, type Page } from '@playwright/test'
import { addNode } from './canvas'

const synopsis = '林晚拿起铁盒。老周推开铁门。天台传来脚步。铁盒掉在地上。'

/** 通过添加菜单创建文档，再按公开节点声明连接测试需要的上游和序列。 */
export async function createStoryWorkflow(page: Page, idea = synopsis) {
  await addNode(page, '文档')
  await page.waitForFunction(() =>
    [...window.__plein.engine.doc.elements()].some((el) => el.kind === 'markdown'),
  )
  const connected = await page.evaluate((idea) => {
    const { engine, addNode, connect } = window.__plein
    const doc = engine.doc
    const source = [...doc.elements()].find((el) => el.kind === 'markdown')!
    const text = doc.getText(source.id)!
    text.delete(0, text.length)
    text.insert(0, idea)
    const { x, y } = doc.worldRect(source.id)
    const script = addNode({
      type: 'plein/llm',
      name: '剧本',
      x: x + 420,
      y,
      params: {
        prompt: '改写为分场剧本，保持人物、动作和台词连贯。',
      },
    })
    const cast = addNode({
      type: 'plein/llm',
      name: '角色与场景抽取',
      x: x + 840,
      y,
      params: {
        prompt:
          '按以下 Markdown 结构提取设定，每个对象一个三级标题。\n## 角色\n### 角色名\n- 外观：\n## 场景\n### 场景名\n- 环境：\n## 道具\n### 道具名\n- 外观：',
      },
    })
    const board = addNode({
      type: 'plein/storyboard',
      name: '分镜（双击展开镜头）',
      x: x + 420,
      y: y + 440,
      params: {
        shotCount: 8,
        prompt: '按剧本顺序拆成 8 个镜头。保留对白，按设定名称写出场的角色、场景与道具。',
      },
    })
    const music = addNode({
      type: 'plein/music',
      name: '配乐',
      x: x + 840,
      y: y + 900,
      params: { prompt: '紧张的弦乐，纯音乐', duration: 30 },
    })
    const sequence = addNode({
      type: 'plein/sequence',
      name: '序列',
      x: x + 1260,
      y: y + 900,
      params: {},
    })
    return [
      connect([source.id, 'text'], [script, 'prompt']),
      connect([script, 'text'], [cast, 'prompt']),
      connect([script, 'text'], [board, 'script']),
      connect([cast, 'text'], [board, 'script']),
      connect([music, 'audio'], [sequence, 'music']),
    ]
  }, idea)
  expect(connected).toEqual([true, true, true, true, true])
}
