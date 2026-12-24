import { connect, createDoc, createElement, type NewElement, type Rect } from '@plein/doc'
import { Shot } from '@plein/nodes'
import { expect, it } from 'vite-plus/test'
import { arrangeCanvas } from './layout'

const node = (nodeType: string, extra: object = {}) =>
  ({
    kind: 'node',
    nodeType,
    x: 0,
    y: 0,
    w: 320,
    h: 320,
    ports: {
      inputs: [{ id: 'references', label: '参考图', type: 'image', multiple: true }],
      outputs: [{ id: 'images', label: '图片', type: 'image' }],
    },
    ...extra,
  }) as NewElement

const overlap = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y

it('短片画布按制作顺序排开，各部分互不重叠；重复整理不再变化，主体顺序保持', () => {
  const doc = createDoc()
  const shots = [1, 2, 3, 4, 5].map((no) => Shot.parse({ id: `s${no}`, no }))
  const script = createElement(doc, {
    kind: 'markdown',
    text: '# 剧本',
    params: { documentType: 'script' },
    x: 0,
    y: 0,
    w: 440,
    h: 280,
  } as NewElement)
  const board = createElement(doc, node('plein/storyboard', { x: 500, params: { shots } }))
  const cards = ['甲', '乙', '丙'].map((name, i) => {
    const card = createElement(doc, node('plein/character', { name, x: i * 5000 }))
    const image = createElement(doc, node('plein/image', { x: i * 5000 - 400 }))
    connect(doc, [image, 'images'], [card, 'references'])
    return card
  })
  // 分镜里的先后与画布上的位置相反，排好后以分镜为准
  const frames = shots.map((shot, i) => {
    const frame = createElement(doc, {
      kind: 'frame',
      x: -i * 900,
      y: 0,
      w: 800,
      h: 300,
    } as NewElement)
    for (const role of ['image', 'video'])
      createElement(
        doc,
        node(`plein/${role}`, {
          parentId: frame,
          params: { aspectRatio: '9:16', source: { storyboard: board, shot: shot.id, role } },
        }),
      )
    return frame
  })
  const note = createElement(doc, {
    kind: 'markdown',
    text: '便签',
    x: 40,
    y: 40,
    w: 200,
    h: 200,
  } as NewElement)

  expect(arrangeCanvas(doc)).toBeGreaterThan(0)
  const tops = doc.children(null)
  for (const a of tops) for (const b of tops) if (a !== b) expect(overlap(a, b)).toBe(false)
  for (const frame of frames)
    for (const kid of doc.children(frame)) {
      expect(kid.h).toBeGreaterThan(kid.w)
      expect(kid.y + kid.h).toBeLessThan(doc.get(frame)!.h)
    }
  const reading = (ids: string[]) =>
    [...ids].sort((a, b) => doc.get(a)!.y - doc.get(b)!.y || doc.get(a)!.x - doc.get(b)!.x)
  expect(reading(frames)).toEqual(frames)
  expect(reading(cards)).toEqual(cards)
  expect(doc.get(script)!.x).toBeLessThan(doc.get(board)!.x)
  expect(doc.get(note)!.y).toBeGreaterThan(Math.max(...frames.map((id) => doc.get(id)!.y)))
  expect(arrangeCanvas(doc)).toBe(0)
})
