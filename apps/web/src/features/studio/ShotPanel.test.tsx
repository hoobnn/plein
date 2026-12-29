// @vitest-environment happy-dom
import type { Engine } from '@plein/canvas-core'
import { createDoc, createElement, type PleinDoc, setParams } from '@plein/doc'
import { Shot } from '@plein/nodes'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { useDocVersion } from '../../canvas/hooks'
import { act, fireEvent, renderApp, screen } from '../../testing/render'
import { patchShot, studioBoards, type StudioShot, updateShot } from './model'
import { BatchPanel, ShotPanel } from './ShotPanel'
import { updateShots } from './shots'

const docs: PleinDoc[] = []
afterEach(() => {
  for (const doc of docs.splice(0)) {
    doc.destroy()
    doc.ydoc.destroy()
  }
})

function setup(count = 2) {
  const doc = createDoc()
  docs.push(doc)
  const engine = { doc } as Engine
  const board = (x: number) =>
    createElement(doc, {
      kind: 'node',
      nodeType: 'plein/storyboard',
      x,
      y: 0,
      w: 300,
      h: 200,
      params: {
        shots: Array.from({ length: count }, (_, i) => ({
          id: 's' + i,
          no: i + 1,
          duration: 4,
          description: '镜头 ' + (i + 1),
        })),
      },
    })
  const id = board(0)
  const all = () => studioBoards(engine).flatMap((group) => group.shots)
  return { doc, engine, board, id, all }
}

it('批量生成方式按跨表镜序排除全片末镜，选择子集和全选都不重复遍历画布', () => {
  const { doc, engine, board, id, all } = setup(30)
  board(400)
  board(800)
  createElement(doc, {
    kind: 'node',
    nodeType: 'plein/video',
    x: 0,
    y: 300,
    w: 300,
    h: 200,
    params: { mode: 'frames', source: { storyboard: id, shot: 's29', role: 'video' } },
  })
  const shots = all()
  const boundary = shots[29]!
  const last = shots.at(-1)!
  expect(boundary.boardId).not.toBe(shots[30]!.boardId)
  const scans = vi.spyOn(doc, 'elements')
  const panel = (stage: 'image' | 'video', selected: StudioShot[]) => (
    <BatchPanel
      engine={engine}
      shots={selected}
      total={shots.length}
      stage={stage}
      onClose={() => {}}
    />
  )
  const { rerender } = renderApp(panel('image', shots))
  expect(scans.mock.calls).toHaveLength(0)
  const mode = () => screen.getByLabelText('生成方式').textContent
  rerender(panel('video', [boundary, last]))
  expect(mode()).toContain('首尾帧')
  rerender(panel('video', [boundary, shots[60]!]))
  expect(mode()).toContain('多个值')
  rerender(panel('video', [last]))
  expect(mode()).toContain('首帧')
  rerender(panel('video', shots))
  expect(mode()).toContain('多个值')
  expect(scans.mock.calls).toHaveLength(0)
})

function renderShot() {
  const fixture = setup()
  const { doc, engine, all } = fixture
  function Panel() {
    useDocVersion(doc)
    const shots = all()
    return <ShotPanel engine={engine} shot={shots[0]!} all={shots} subjects={[]} stage="video" />
  }
  const rendered = renderApp(<Panel />)
  const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
  const edit = (name: string, value: string) => {
    const input = screen.getByLabelText(name)
    fireEvent.change(input, { target: { value } })
    fireEvent.blur(input)
  }
  const shot = () => all()[0]!.shot
  return { ...fixture, ...rendered, button, edit, shot }
}

it('三段镜头缩短到下限后不允许继续拆分，编辑其他镜头保留两镜原序和内容', async () => {
  const { doc, engine, id, all, button, edit, shot, user } = renderShot()
  await user.click(button('拆成分段'))
  await user.click(button('添加分段'))
  edit('分段 2 内容', '回头')
  expect(shot().cuts?.map((cut) => cut.seconds)).toEqual([2, 1, 1])
  edit('时长（秒）', '1')
  expect(shot().duration).toBe(1.5)
  expect(shot().cuts?.map((cut) => cut.seconds)).toEqual([0.5, 0.5, 0.5])
  expect(button('添加分段').disabled).toBe(true)
  await user.click(button('添加分段'))
  edit('分段 3 内容', '关门')
  act(() => updateShot(engine, id, 's1', { description: '下一镜' }))
  expect(all().map((row) => row.shot.description)).toEqual(['镜头 1', '下一镜'])
  const raw = doc.get(id)!.params!.shots as unknown[]
  expect(raw.map((row) => Shot.parse(row).id)).toEqual(['s0', 's1'])
  expect(shot().cuts?.map((cut) => cut.text)).toEqual(['', '回头', '关门'])
})

it('批量调整时长后按每段最少半秒分配，末段太短时从前段借时长', async () => {
  const { engine, id, all, button, edit, shot, user } = renderShot()
  const cuts = [3, 0.5, 0.5].map((seconds, i) => ({ seconds, text: '分段' + i }))
  act(() => updateShot(engine, id, 's0', { cuts }))
  act(() => updateShots(engine, all(), { duration: 2 }))
  expect(shot().cuts?.map((cut) => cut.seconds)).toEqual([1, 0.5, 0.5])
  await user.click(button('添加分段'))
  expect(shot().duration).toBe(2)
  expect(shot().cuts?.map((cut) => cut.seconds)).toEqual([0.5, 0.5, 0.5, 0.5])
  expect(button('添加分段').disabled).toBe(true)
  await user.click(button('删除分段 4'))
  expect(shot().duration).toBe(2)
  expect(shot().cuts?.map((cut) => cut.text)).toEqual(['分段0', '分段1', '分段2'])
  edit('分段 1 时长（秒）', '30')
  expect(shot().duration).toBe(30)
  expect(shot().cuts?.reduce((sum, cut) => sum + cut.seconds, 0)).toBeCloseTo(30)
})

it('异常的分段补丁不写入，编辑可读镜头和同步对白身份不丢失旧的异常行', () => {
  const { doc, engine, id, all } = setup()
  const cuts = [
    { seconds: 0.3, text: '旧内容' },
    { seconds: 1, text: '保留' },
  ]
  const original = all()[0]!.shot
  updateShot(engine, id, 's0', { cuts })
  expect(all()[0]!.shot).toEqual(original)
  const damaged = { ...original, cuts }
  const other = all()[1]!.shot
  setParams(doc, id, { shots: [damaged, other] })
  updateShot(engine, id, 's1', { dialogue: [{ character: '甲', line: '你好' }] })
  const rows = doc.get(id)!.params!.shots as unknown[]
  expect(rows).toHaveLength(2)
  expect(rows[0]).toEqual(damaged)
  expect(rows[1]).toMatchObject({ id: 's1', dialogue: [{ id: expect.any(String), line: '你好' }] })
})

it('按帧计算的镜头时长在多段缩放后仍精确，极短分段不挤占其他段的半秒下限', () => {
  for (let count = 2; count <= 12; count++) {
    const cuts = Array.from({ length: count }, (_, i) => ({
      text: '分段' + i,
      seconds: i % 2 ? 0.5 : 20,
    }))
    const base = Shot.parse({ id: 'a', no: 1, cuts })
    for (const duration of [1, count / 2 + 1 / 24, 257 / 30, 30]) {
      const next = patchShot(base, { duration })
      expect(next.duration).toBe(Math.max(count / 2, duration))
      expect(next.cuts?.map((c) => c.text)).toEqual(cuts.map((c) => c.text))
      expect(next.cuts?.every((cut) => cut.seconds >= 0.5)).toBe(true)
      expect(next.cuts?.reduce((sum, cut) => sum + cut.seconds, 0)).toBeCloseTo(next.duration, 10)
    }
  }
})
