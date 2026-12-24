import { subjectImageNode, subjectImagePrompt } from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import {
  connect,
  createElement,
  type NewElement,
  PleinDoc,
  scriptDocument,
  setText,
} from '@plein/doc'
import { expect, it } from 'vite-plus/test'
import { setSubjectKind } from './actions'
import { needsLook, studioBoards, studioSubjects } from './model'

const PLOT = '阿峥把餐盒放进餐箱，抬头看见路灯下的小狗。'
const STORY = `# 雨夜\n阿峥，二十六岁，板寸，藏青色外卖雨衣\n\n${PLOT}\n阿峥：谁在那儿？`

const node = (nodeType: string, name: string, params: Record<string, unknown>) =>
  ({
    kind: 'node',
    nodeType,
    name,
    x: 0,
    y: 0,
    w: 200,
    h: 200,
    params,
    ports: {
      inputs: [{ id: 'references', label: '参考图', type: 'image', multiple: true }],
      outputs: [{ id: 'images', label: '图片', type: 'image' }],
    },
  }) as NewElement

function setup(subjects?: unknown[]) {
  const doc = new PleinDoc()
  const script = createElement(doc, { ...scriptDocument(), x: 0, y: 0 } as NewElement)
  setText(doc, script, STORY)
  createElement(
    doc,
    node('plein/storyboard', '分镜', {
      ...(subjects ? { subjects } : {}),
      shots: [
        {
          id: 'a',
          no: 1,
          duration: 5,
          shotSize: '中景',
          description: PLOT,
          characters: ['阿峥', '餐盒', '雨夜巷口', '小狗'],
          dialogue: [{ character: '阿峥', line: '谁在那儿？' }],
        },
      ],
    }),
  )
  const engine = { doc } as unknown as Engine
  const kinds = () =>
    Object.fromEntries(
      studioSubjects(engine, studioBoards(engine)).map((item) => [item.name, item.kind]),
    )
  return { doc, engine, kinds }
}

it('分镜没有出场清单时，物件不当成角色自动出定妆图', () => {
  const { engine, kinds } = setup()
  expect(kinds()).toEqual({ 阿峥: 'character', 餐盒: 'prop', 雨夜巷口: 'scene', 小狗: 'character' })
  const drawn = studioSubjects(engine, studioBoards(engine)).filter(needsLook)
  expect(drawn.map((item) => item.name)).not.toContain('餐盒')
})

it('有出场清单时以清单为准', () => {
  const { kinds } = setup([{ name: '餐盒', kind: 'character', description: '' }])
  expect(kinds()).toMatchObject({ 餐盒: 'character', 小狗: 'prop' })
})

it('早先误建成角色的物件给出建议；更正后剧情叙述不再进提示词，一步撤销', () => {
  const { doc, engine } = setup()
  const card = createElement(doc, node('plein/character', '餐盒', { description: PLOT }))
  const image = createElement(
    doc,
    node('plein/image', '餐盒 · 定妆图', { prompt: subjectImagePrompt(doc.get(card)!) }),
  )
  connect(doc, [image, 'images'], [card, 'references'])
  const find = () =>
    studioSubjects(engine, studioBoards(engine)).find((item) => item.name === '餐盒')!
  expect(find().likely).toBe('prop')

  setSubjectKind(engine, [{ id: card, kind: 'prop' }])
  expect(find()).toMatchObject({ kind: 'prop', description: '', likely: undefined })
  const prompt = String(subjectImageNode(doc, card)?.params?.prompt)
  expect(prompt).toContain('道具设定图')
  expect(prompt).not.toContain('阿峥')

  doc.undo.undo()
  expect(find()).toMatchObject({ kind: 'character', description: PLOT })
})

it('用户写过外观的主体不提示改类型', () => {
  const { doc, engine } = setup()
  createElement(doc, node('plein/character', '餐盒', { description: '会说话的蓝色餐盒，圆眼睛' }))
  const found = studioSubjects(engine, studioBoards(engine)).find((item) => item.name === '餐盒')
  expect(found?.likely).toBeUndefined()
})
