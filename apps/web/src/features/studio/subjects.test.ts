import { subjectImageNode, subjectImagePrompt } from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import { builtinPreset, presetChoice } from '@plein/nodes'
import {
  connect,
  createElement,
  type NewElement,
  PleinDoc,
  scriptDocument,
  setText,
  setParams,
} from '@plein/doc'
import { expect, it } from 'vite-plus/test'
import { commonDirections } from './Directing'
import { setLook, setSubjectKind, updateSubject } from './actions'
import { FILM_SETTINGS, inheritedSettings } from './settings'
import { needsLook, studioBoards, studioSubjects, patchShot } from './model'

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
      inputs: [
        { id: 'references', label: '参考图', type: 'image', multiple: true },
        { id: 'script', label: '剧本', type: 'text' },
      ],
      outputs: [{ id: 'images', label: '图片', type: 'image' }],
    },
  }) as NewElement

function setup(subjects?: unknown[]) {
  const doc = new PleinDoc()
  const script = createElement(doc, { ...scriptDocument(), x: 0, y: 0 } as NewElement)
  setText(doc, script, STORY)
  const board = createElement(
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
  return { doc, engine, kinds, script, board }
}

it('组合张数只作用于对应剧本的新镜头，主体和续集不继承，也不沿用单镜的临时张数', () => {
  const { engine, doc, script, board } = setup()
  setParams(doc, script, { [FILM_SETTINGS]: { image: { model: 'a', count: 2 } } })
  connect(doc, [script, 'text'], [board, 'script'])
  const sibling = createElement(
    doc,
    node('plein/image', '单镜', { model: 'b', count: 4, source: { role: 'image' } }),
  )
  expect(inheritedSettings(engine, 'image', new Set(), board)).toEqual({ model: 'b', count: 2 })
  expect(inheritedSettings(engine, 'image', new Set())).toEqual({ model: 'b' })
  expect(inheritedSettings(engine, 'image', new Set([sibling]))).toEqual({ model: 'a' })
})

it('更正主体类型时按用途切换造型或环境，保留手动修改，动作只用于镜头', () => {
  const { engine, doc, board } = setup()
  const pick = (key: string) => presetChoice(builtinPreset('plein/' + key)!)
  const wardrobe = pick('wardrobe-jacket'),
    weather = pick('weather-drizzle'),
    action = pick('action-turn')
  setParams(doc, board, { creativeDefaults: { wardrobe, weather, action } })
  const card = createElement(doc, node('plein/character', '主角', {}))
  const image = createElement(
    doc,
    node('plein/image', '定妆图', {
      prompt: subjectImagePrompt(doc.get(card)!),
      creative: { wardrobe },
    }),
  )
  connect(doc, [image, 'images'], [card, 'references'])
  setSubjectKind(engine, [{ id: card, kind: 'scene' }])
  expect(doc.get(image)?.params?.creative).toEqual({ weather })
  setSubjectKind(engine, [{ id: card, kind: 'prop' }])
  expect(doc.get(image)?.params?.creative).toBeUndefined()
  setParams(doc, image, { creative: { action } })
  setSubjectKind(engine, [{ id: card, kind: 'character' }])
  expect(doc.get(image)?.params?.creative).toEqual({ action })
})

it('切换全片画风会同步主体图，手动移除参考图或单独覆盖提示词后保留修改', () => {
  const { engine, doc } = setup()
  const board = [...doc.elements()].find((el) => el.nodeType === 'plein/storyboard')!
  setParams(doc, board.id, { styleApart: true })
  const card = createElement(doc, node('plein/character', '阿峥', { description: '板寸' }))
  const image = createElement(
    doc,
    node('plein/image', '阿峥 · 定妆图', { prompt: subjectImagePrompt(doc.get(card)!) }),
  )
  connect(doc, [image, 'images'], [card, 'references'])
  const a = 'a'.repeat(64),
    b = 'b'.repeat(64)
  setLook(engine, board.id, '胶片', [a])
  expect(doc.get(image)?.params).toMatchObject({
    prompt: expect.stringContaining('画风：胶片'),
    planImages: { style: [a] },
  })
  setLook(engine, board.id, '胶片', [b])
  expect(doc.get(image)?.params?.planImages).toEqual({ style: [b] })
  setParams(doc, image, { planImages: undefined })
  setLook(engine, board.id, '国画', [a])
  expect(doc.get(image)?.params?.planImages).toBeUndefined()
  expect(doc.get(image)?.params?.prompt).toContain('画风：国画')
  setParams(doc, image, { prompt: '单独手改' })
  setLook(engine, board.id, '动画', [b])
  expect(doc.get(image)?.params?.prompt).toBe('单独手改')
})

it('套用全片光影只继承该项参考图，保留每个镜头原来的配色和镜头图', () => {
  const { engine } = setup()
  const shot = studioBoards(engine)[0]!.shots[0]!.shot
  const a = 'a'.repeat(64),
    b = 'b'.repeat(64),
    c = 'c'.repeat(64)
  const current = { ...shot, directionImages: { palette: [a], lens: [b] } }
  const next = patchShot(current, {
    lighting: '侧光',
    directionImages: { lighting: [c], palette: [b] },
  })
  expect(next.directionImages).toEqual({ palette: [a], lens: [b], lighting: [c] })
  const mixed = commonDirections([
    next,
    { ...next, directionImages: { ...next.directionImages, lighting: [a] } },
  ])
  expect(mixed.lighting).toBeUndefined()
  expect(mixed.directionImages).toEqual({ palette: [a], lens: [b] })
  expect(patchShot(next, { lighting: '' }).directionImages).toEqual({ palette: [a], lens: [b] })
})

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

it('主体改名同步出场、对白、手写引用和自动提示词，一次撤销全部恢复', () => {
  const { engine, doc } = setup()
  const card = createElement(doc, node('plein/character', '阿峥', { description: '板寸' }))
  const before = subjectImagePrompt(doc.get(card)!)
  const image = createElement(doc, node('plein/image', '定妆图', { prompt: before }))
  connect(doc, [image, 'images'], [card, 'references'])
  const manual = createElement(doc, node('plein/image', '手写', { prompt: '@阿峥 到站了' }))
  const shot = () => studioBoards(engine)[0]!.shots[0]!.shot
  const cast = () => studioSubjects(engine, studioBoards(engine))
  updateSubject(engine, card, { name: '夏至', description: '短发' })
  expect(cast().find((s) => s.id === card)).toMatchObject({ name: '夏至', shots: 1 })
  expect(cast().some((s) => s.name === '阿峥')).toBe(false)
  expect(shot().characters).toEqual(['夏至', '餐盒', '雨夜巷口', '小狗'])
  expect(shot().dialogue[0]).toMatchObject({ character: '夏至', line: '谁在那儿？' })
  expect(doc.get(manual)?.params?.prompt).toBe('@夏至 到站了')
  expect(doc.get(card)?.params?.description).toBe('短发')
  expect(doc.get(image)?.params?.prompt).toBe(subjectImagePrompt(doc.get(card)!))
  doc.undo.undo()
  expect(cast().find((s) => s.id === card)).toMatchObject({ name: '阿峥', shots: 1 })
  expect(shot().dialogue[0]?.character).toBe('阿峥')
  expect(shot().characters[0]).toBe('阿峥')
  expect(doc.get(manual)?.params?.prompt).toBe('@阿峥 到站了')
  expect(doc.get(image)?.params?.prompt).toBe(before)
  expect(doc.get(card)?.params?.description).toBe('板寸')
})

it('主体改名冲突时保留原名称和外观，手写定妆图提示词不会被模板覆盖', () => {
  const { engine, doc } = setup()
  const card = createElement(doc, node('plein/character', '阿峥', { description: '板寸' }))
  const image = createElement(doc, node('plein/image', '定妆图', { prompt: '只用剪影' }))
  connect(doc, [image, 'images'], [card, 'references'])
  updateSubject(engine, card, { name: '餐盒', description: '短发' })
  expect(doc.get(card)).toMatchObject({ name: '阿峥', params: { description: '板寸' } })
  updateSubject(engine, card, { name: '夏至' })
  expect(doc.get(card)?.name).toBe('夏至')
  expect(doc.get(image)?.params?.prompt).toBe('只用剪影')
})
