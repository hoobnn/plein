import type { Engine } from '@plein/canvas-core'
import { type CanvasElement, inputEdges } from '@plein/doc'
import {
  ANIMATIC_TYPE,
  animaticNode,
  arrangeAnimatic,
  arrangeSequence,
  sequenceNode,
  type SequenceParams,
  sequenceRowKey,
} from '@plein/nodes'
import type { PortValue } from '@plein/plugin-sdk'
import { findNode, upstreams, validate } from '../../canvas/nodes'
import { useCanvas } from '../../stores/canvas'
import { useCatalog } from '../../stores/catalog'
import { sequenceInputValue, sequenceSourceIdentity } from './instanceModel'
import type { Row } from './types'

/** 精剪与成片预览都按同一组实际连线解析音画素材。 */
export function sequenceInputs(
  engine: Engine,
  id: string,
  catalog = useCatalog.getState().catalog,
) {
  const canvasId = useCanvas.getState().canvasId
  const ups = upstreams(engine, id, catalog)
  const edges = new Map(inputEdges(engine.doc, id).map((edge) => [edge.id, edge]))
  const values = (port: string): PortValue[] =>
    (ups.get(port) ?? []).flatMap((u) => {
      const edge = edges.get(u.edgeId)
      return edge ? [sequenceInputValue(u.source, edge, u.value, canvasId)] : []
    })
  return { canvasId, ups, values }
}

/** 从画布连线读出各端口的值，交给与服务端相同的 arrangeSequence 排序；没结果的上游先占位 */
export function readSequence(engine: Engine, id: string, catalog = useCatalog.getState().catalog) {
  const el = engine.doc.get(id)
  if (el?.nodeType === ANIMATIC_TYPE) {
    const params = animaticNode.params.parse(el.params)
    const rows: Row[] = arrangeAnimatic(params).map((c) => ({
      ...c,
      el: c.clip.source ? engine.doc.get(c.clip.source) : undefined,
      pending: !c.clip.assetId,
    }))
    return {
      el,
      params,
      rows,
      dialogue: [],
      sfx: [],
      music: undefined as string | undefined,
      overlays: [] as PortValue[],
      overlaySources: [] as { value: string; label: string }[],
      animatic: params,
      inputProblem: null,
    }
  }
  const params = sequenceNode.params.parse(el?.params ?? {}) as SequenceParams
  const { canvasId, ups, values } = sequenceInputs(engine, id, catalog)
  const inputs = { clips: values('clips'), dialogue: values('dialogue'), sfx: values('sfx') }
  const named = new Map<string, CanvasElement>()
  for (const list of ups.values()) for (const u of list) named.set(u.source.id, u.source)
  const rows: Row[] = arrangeSequence(params, inputs)
    // 来源被删掉的剪辑实例不再占一行：素材已经没有了，列出来也播不出来
    // （固定段自己带着文件，来源删了照样能播，界面上另有一句说明）
    .filter(
      (c) =>
        !c.source ||
        !!c.segment ||
        engine.doc.has(c.source) ||
        (c.clip.sourceCanvasId !== undefined && c.clip.sourceCanvasId !== canvasId),
    )
    .map((c) => ({
      ...c,
      el: c.source ? (engine.doc.get(c.source) ?? named.get(c.source)) : undefined,
      pending: !c.clip.assetId,
    }))
  const options = (port: 'dialogue' | 'sfx') =>
    (ups.get(port) ?? []).map((u, i) => ({
      value: u.source.id,
      label: u.source.name ?? `${port === 'dialogue' ? '对白' : '音效'} ${i + 1}`,
      caption: u.value && 'caption' in u.value ? u.value.caption : undefined,
    }))
  const music = values('music').find((v) => 'assetId' in v && v.assetId)
  const node = findNode(catalog, el?.nodeType)
  return {
    el,
    params,
    rows,
    dialogue: options('dialogue'),
    sfx: options('sfx'),
    overlays: values('overlays').filter((value) => 'assetId' in value && !!value.assetId),
    overlaySources: (ups.get('overlays') ?? []).map((upstream, index) => ({
      value: upstream.source.id,
      label: upstream.source.name ?? `叠加素材 ${index + 1}`,
    })),
    music: music && 'assetId' in music ? music.assetId : undefined,
    animatic: undefined,
    inputProblem: el && node ? validate(node, el, ups, catalog) : null,
  }
}

/** 工程内容身份不包含节点运行进度、画布位置等无关变化。 */
export function projectSourceKey(read: ReturnType<typeof readSequence>) {
  return JSON.stringify({
    type: read.el?.nodeType,
    name: read.el?.name,
    params: read.params,
    rows: read.rows.map(({ el: _, ...row }) => row),
    music: read.music,
    overlays: read.overlays,
  })
}

/** 只比较已提交的镜头布局；本地修剪草稿、名称和混音等不使有效手势失效。 */
export function sequenceInteractionKey(
  read: ReturnType<typeof readSequence>,
  duration: (assetId: string) => number | undefined,
  readOnly: boolean,
) {
  return JSON.stringify([
    readOnly,
    read.el?.nodeType,
    read.params.transition,
    read.params.transitionDuration,
    read.rows.map((row) => [
      sequenceRowKey(row),
      sequenceSourceIdentity(row),
      row.pending,
      row.in,
      row.out,
      row.speed,
      row.transition,
      row.transitionDuration,
      read.animatic ? row.out : duration(row.clip.assetId),
    ]),
  ])
}
