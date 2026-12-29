/** 测试与迁移基准共享的节点夹具，不依赖测试运行时。 */
import { createElement, type PleinDoc, type Port } from '@plein/doc'
import { corePlugin } from '@plein/nodes'
import { nodeElementOf } from '@plein/capabilities'
import { type Capability, describeNode, modelRef, withDefaultModel } from '@plein/plugin-sdk'
import { mockProvider } from '@plein/providers'

type PortSpec = { id: string; label: string; type: Port['type']; multiple?: boolean }
const toPort = ({ id, label, type, multiple }: PortSpec): Port => ({
  id,
  label,
  type,
  ...(multiple ? { multiple: true } : {}),
})

/** 按节点定义生成元素上的端口 */
function portsOf(def: { inputs: readonly PortSpec[]; outputs: readonly PortSpec[] }) {
  return { inputs: def.inputs.map(toPort), outputs: def.outputs.map(toPort) }
}

const DEFS = new Map(corePlugin.nodes.map((d) => [d.type, d as Parameters<typeof portsOf>[0]]))
const CAPABILITIES = new Map(corePlugin.nodes.map((d) => [d.type, d.capability]))

/** 第 1 版视频节点的端口（首帧输入）：文档里的旧节点仍是这样，运行前迁移 */
export const VIDEO_V1_PORTS = {
  inputs: [
    { id: 'prompt', label: '提示词', type: 'text' as const, multiple: true },
    { id: 'firstFrame', label: '首帧', type: 'image' as const },
  ],
  outputs: [{ id: 'video', label: '视频', type: 'video' as const }],
}

export interface NodeOptions {
  params?: Record<string, unknown>
  /** 默认取当前节点定义的端口 */
  ports?: { inputs: Port[]; outputs: Port[] }
  name?: string
  nodeVersion?: number
  x?: number
  y?: number
  w?: number
  h?: number
  parentId?: string
}

/** mock 平台里支持该能力的第一个模型，即开发环境的默认模型 */
export function mockModel(capability: Capability) {
  const m = mockProvider.models.find((x) => x.capabilities.includes(capability))
  return m ? modelRef(mockProvider.id, m.id) : ''
}

/** 按内置节点声明建卡片骨架（展开分镜、建设定卡用），和界面上新建一样写上默认模型（mock） */
export function makeNode(type: string) {
  const def = corePlugin.nodes.find((d) => d.type === type)
  return (
    def && nodeElementOf(withDefaultModel(describeNode(def, 'plein/core'), (c) => mockModel(c)))
  )
}

/**
 * 往文档里放一个节点；位置默认 (0, 0)，尺寸 200×200。
 * 调模型的节点没给 model 时按新建节点的规则写上默认模型（mock）
 */
export function addNode(doc: PleinDoc, nodeType: string, opts: NodeOptions = {}) {
  const def = DEFS.get(nodeType)
  const { ports = def && portsOf(def), nodeVersion = 1, x = 0, y = 0, w = 200, h = 200 } = opts
  const cap = CAPABILITIES.get(nodeType)
  const model = cap && opts.params?.model === undefined ? mockModel(cap) : ''
  const params = model ? { ...opts.params, model } : opts.params
  return createElement(doc, {
    kind: 'node',
    nodeType,
    nodeVersion,
    ...(opts.name !== undefined ? { name: opts.name } : {}),
    ...(params ? { params } : {}),
    ...(ports ? { ports } : {}),
    ...(opts.parentId ? { parentId: opts.parentId } : {}),
    x,
    y,
    w,
    h,
  })
}

/** 角色卡：设定、音色等放在 params 里，连入的参考图就是它的输出 */
export function addCharacter(
  doc: PleinDoc,
  name: string,
  params: Record<string, unknown>,
  at: Pick<NodeOptions, 'x' | 'y' | 'w' | 'h'> = {},
) {
  return addNode(doc, 'plein/character', { name, params, ...at })
}
