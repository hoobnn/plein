// @vitest-environment happy-dom
import { connect, createElement, inputEdges, reorderInputs } from '@plein/doc'
import { openDoc } from '@plein/doc/testing'
import { characterNode, sceneNode } from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import type { Catalog } from '@plein/protocol'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { useDocVersion } from '../../canvas/hooks'
import { nodeElement, upstreams } from '../../canvas/nodes'
import { mediaTestEngine } from '../../shell/media-tools/testEngine'
import { act, renderApp, screen } from '../../testing/render'
import { Inputs } from './Inputs'

const role = { ...describeNode(characterNode, 'plein/core'), executable: true }
const scene = { ...describeNode(sceneNode, 'plein/core'), executable: true }
const catalog = { nodes: [role, scene] } as unknown as Catalog
const docs: ReturnType<typeof openDoc>[] = []
afterEach(() => docs.splice(0).forEach((doc) => doc.destroy()))

function setup() {
  const doc = openDoc()
  docs.push(doc)
  const card = (name: string, node = role) =>
    createElement(doc, { ...nodeElement(node), name, x: 0, y: 0 })
  const a = card('角色')
  const b = card('场景', scene)
  const link = (from: string, to: string) => connect(doc, [from, 'images'], [to, 'references'])!
  const engine = mediaTestEngine(doc)
  const inputs = (id: string) => upstreams(engine, id, catalog).get('references') ?? []
  return { doc, engine, card, a, b, link, inputs }
}

it.each([2, 3])('打开已有 %i 张互相引用的卡片时可定位并断开循环', async (count) => {
  const { doc, engine, card, a, b, link, inputs } = setup()
  const edge = link(b, a)
  if (count === 2) link(a, b)
  else {
    const c = card('另一角色')
    link(a, c)
    link(c, b)
  }
  expect(inputs(a)).toMatchObject([{ cycle: true, edgeId: edge.id }])
  expect(inputs(b)[0]?.cycle).toBe(true)
  function Harness() {
    useDocVersion(doc)
    return (
      <Inputs engine={engine} el={doc.get(a)!} node={role} ups={upstreams(engine, a, catalog)} />
    )
  }
  const { user } = renderApp(<Harness />)
  expect(screen.getByText('「场景」存在循环引用')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '定位来源' }))
  expect(engine.selection.set).toHaveBeenCalledWith([b])
  await user.click(screen.getByRole('button', { name: '断开连线' }))
  act(() => doc.flush())
  expect(screen.queryByText(/存在循环引用/)).toBeNull()
  expect(inputEdges(doc, a)).toEqual([])
  expect(inputs(b)[0]?.cycle).toBeUndefined()
})

it('共享上游只解析首张参考图，不误判第二条路径为循环，重排后按新顺序读取', () => {
  const { doc, card, link, a, b, inputs } = setup()
  const shared = card('共用')
  const root = card('汇总')
  const ref = (assetId: string) =>
    createElement(doc, { kind: 'image', x: 0, y: 0, w: 200, h: 100, assetId })
  const first = connect(doc, [ref('one'), 'image'], [shared, 'references'])!
  const second = connect(doc, [ref('two'), 'image'], [shared, 'references'])!
  link(shared, a)
  link(shared, b)
  link(a, root)
  link(b, root)
  const scans = vi.spyOn(doc, 'edges')
  const values = () => inputs(root).map((u) => u.value)
  expect(values()).toEqual(Array(2).fill({ type: 'image', assetId: 'one' }))
  expect(scans.mock.calls.length).toBeLessThanOrEqual(2)
  reorderInputs(doc, [shared, 'references'], [second.id, first.id])
  expect(values()).toEqual(Array(2).fill({ type: 'image', assetId: 'two' }))
})
