import { addResults, adoptResult, connect, createElement, setText } from '@plein/doc'
import { openDoc } from '@plein/doc/testing'
import { expect, it, vi } from 'vite-plus/test'
import { addNode, bootServer, createCanvas } from '../testing'
import { mentionEdges } from './mentions'

const edge = (from: string, to: string) => ({ from: [from, '@'], to: [to, '@'] })

it('无过期根节点跳过建图，检查引用时只遍历一次全部边', async () => {
  const { server } = await bootServer()
  const { id, doc } = await createCanvas(server)
  addNode(doc, 'plein/character', { name: '林夏' })
  const text = addNode(doc, 'plein/text', { params: { text: '普通文案' } })
  for (let i = 0; i < 50; i++) {
    const image = addNode(doc, 'plein/image', { params: { prompt: '风景' } })
    connect(doc, [text, 'text'], [image, 'prompt'])
  }
  const graph = vi.spyOn(server.runs, 'executionGraph')
  expect(await server.runs.staleNodes(id, 'local')).toEqual({ stale: [], upstream: [], kept: [] })
  expect(graph).not.toHaveBeenCalled()
  const scan = vi.spyOn(doc, 'edges')
  expect(mentionEdges(doc)).toEqual([])
  expect(scan).toHaveBeenCalledTimes(1)
})

it('上游 Markdown 与当前文本结果里的 @ 引用也算消费节点的依赖', () => {
  const doc = openDoc()
  const role = createElement(doc, {
    kind: 'node',
    id: 'role',
    nodeType: 'plein/character',
    name: '林夏',
    x: 0,
    y: 0,
    w: 100,
    h: 100,
  })
  const markdown = createElement(doc, {
    kind: 'markdown',
    id: 'md',
    x: 0,
    y: 200,
    w: 100,
    h: 100,
  })
  setText(doc, markdown, '镜头参考 @林夏 的造型')
  const image = createElement(doc, {
    kind: 'node',
    id: 'image',
    nodeType: 'plein/image',
    x: 400,
    y: 0,
    w: 100,
    h: 100,
    params: {},
    ports: {
      inputs: [{ id: 'prompt', label: '提示词', type: 'text', multiple: true }],
      outputs: [{ id: 'images', label: '图片', type: 'image' }],
    },
  })
  connect(doc, [markdown, 'text'], [image, 'prompt'])
  expect(mentionEdges(doc)).toEqual([edge(role, image)])

  // 已采用的上游文本结果同样参与解析；历史未采用的候选不算。
  const adoptedRole = createElement(doc, {
    kind: 'node',
    id: 'adopted-role',
    nodeType: 'plein/character',
    name: '陈野',
    x: 0,
    y: 300,
    w: 100,
    h: 100,
  })
  createElement(doc, {
    kind: 'node',
    id: 'history-role',
    nodeType: 'plein/character',
    name: '周明',
    x: 0,
    y: 320,
    w: 100,
    h: 100,
  })
  const textNode = createElement(doc, {
    kind: 'node',
    id: 'text-node',
    nodeType: 'plein/llm',
    x: 0,
    y: 400,
    w: 100,
    h: 100,
    params: {},
    ports: {
      inputs: [],
      outputs: [{ id: 'text', label: '输出', type: 'text' }],
    },
  })
  addResults(doc, textNode, [
    {
      id: 'old',
      runId: 'run-old',
      at: 1,
      port: 'text',
      value: { type: 'text', text: '旧稿 @周明' },
    },
    {
      id: 'current',
      runId: 'run-current',
      at: 2,
      port: 'text',
      value: { type: 'text', text: '现在的稿子 @陈野' },
    },
  ])
  adoptResult(doc, textNode, 'current')
  connect(doc, [textNode, 'text'], [image, 'prompt'])
  // 只有被采用的 current 里的 @陈野 建立依赖；未采用的 old 里的 @周明 不算。
  expect(mentionEdges(doc)).toEqual([edge(role, image), edge(adoptedRole, image)])

  // 纯文本节点没有采用结果时按它就地计算的正文建立依赖。
  const inline = createElement(doc, {
    kind: 'node',
    id: 'inline',
    nodeType: 'plein/text',
    x: 0,
    y: 600,
    w: 100,
    h: 100,
    params: { text: '继续 @林夏' },
    ports: {
      inputs: [],
      outputs: [{ id: 'text', label: '文本', type: 'text' }],
    },
  })
  connect(doc, [inline, 'text'], [image, 'prompt'])
  // 纯文本节点自己的正文也引用角色，它本身也要排在角色卡片之后。
  expect(mentionEdges(doc)).toEqual([
    edge(role, image),
    edge(adoptedRole, image),
    edge(role, inline),
  ])
  doc.destroy()
})
