import {
  adoptResultManually,
  isRejectedResult,
  deleteElements,
  deletionTargets,
  type PleinDoc,
  mediaSize,
  removalChangesCurrent,
  removeEdges,
  removeResultsWithReceipt,
  scriptDocument,
  setParams,
  setParent,
  setText,
  updateElement,
} from '@plein/doc'
import { STORYBOARD_TYPE } from '@plein/nodes'
import { z } from 'zod'
import { modelParamOf } from '@plein/plugin-sdk'
import { CapabilityError, defineCapability } from './define'
import { prepareRename, renameElement } from './rename'
import { link, need, placeNew, prepareLink } from './place'
import { nodeElementOf } from './story/nodes'
import { writeStoryboardShots } from './story/storyboard'
import { bounded, fitsPage } from './read-view'
import { clip, summarize } from './summary'

/** 画布读写能力：只依赖文档和节点目录，前后端共用 */

const id = z.string().min(1).max(200)
const position = {
  near: id.optional().describe('放在这个元素右侧的空位；不填且没给 x/y 时放在画布内容右侧'),
  x: z.number().optional().describe('世界坐标 x（左上角），与 near 二选一'),
  y: z.number().optional(),
  parent_id: id.optional().describe('放进这个分组框里'),
}

export const getCanvas = defineCapability({
  name: 'get_canvas',
  title: '查看画布',
  description:
    '读取当前画布：所有元素（id、类型、名称、位置、节点参数、运行状态、当前结果）和连线。开始工作前先调用它。',
  group: 'read',
  where: 'doc',
  effect: 'read',
  input: z.object({ frame_id: id.optional().describe('只看这个分组框里的内容') }),
  run: (ctx, { frame_id }) =>
    ctx.withDoc((doc) => {
      const els = frame_id
        ? [need(doc, frame_id), ...doc.descendants(frame_id)]
        : [...doc.elements()]
      const ids = new Set(els.map((e) => e.id))
      const edges = [...doc.edges()]
        .filter((e) => ids.has(e.from[0]) || ids.has(e.to[0]))
        .map((e) => `${e.id}: ${e.from[0]}.${e.from[1]} → ${e.to[0]}.${e.to[1]}`)
      return { elements: els.map((el) => summarize(doc, el, false)), edges }
    }),
})

export const getElement = defineCapability({
  name: 'get_element',
  title: '查看元素',
  description: '读取一个元素的完整信息：全部参数、Markdown 正文、所有历史结果（含结果 id）。',
  group: 'read',
  where: 'doc',
  effect: 'read',
  input: z.object({ id }),
  run: (ctx, { id }) => ctx.withDoc((doc) => summarize(doc, need(doc, id), true)),
})

export const findElements = defineCapability({
  name: 'find_elements',
  title: '查找元素',
  description:
    '按名称、正文、提示词关键字或类型查找元素，返回精简摘要。画布很大时用它代替 get_canvas。frame_id 只在某个分组里找；detail=brief 只给 id、名称、类型、所属分组、位置、运行状态和 120 字预览，适合先定位再用 get_element 读详情。结果按大小分页：有 next_offset 时带上它续读。',
  group: 'read',
  where: 'doc',
  effect: 'read',
  input: z.object({
    query: z.string().max(200).optional().describe('关键字，匹配名称、Markdown 正文和文本参数'),
    kind: z.string().optional().describe('元素类型：node、image、video、audio、markdown、frame'),
    node_type: z.string().optional().describe('节点类型，如 plein/image'),
    frame_id: z.string().optional().describe('只在这个分组（含嵌套分组）里查找'),
    detail: z.enum(['summary', 'brief']).default('summary'),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  run: (ctx, a) =>
    ctx.withDoc((doc) => {
      const q = a.query?.trim().toLowerCase()
      const text = (v: unknown) => typeof v === 'string' && v.toLowerCase().includes(q!)
      const scope = a.frame_id
        ? (need(doc, a.frame_id), doc.descendants(a.frame_id))
        : doc.elements()
      const hits = [...scope].filter((el) => {
        if (a.kind && el.kind !== a.kind) return false
        if (a.node_type && el.nodeType !== a.node_type) return false
        if (!q) return true
        return text(el.name) || text(el.text) || Object.values(el.params ?? {}).some(text)
      })
      const brief = (el: (typeof hits)[number]) => {
        const s = summarize(doc, el, false)
        const prompt = el.params?.prompt
        const body =
          typeof el.text === 'string' ? el.text : typeof prompt === 'string' ? prompt : undefined
        return {
          id: s.id,
          kind: s.kind,
          ...(s.name ? { name: s.name } : {}),
          ...(s.type ? { type: s.type } : {}),
          ...(s.parent ? { parent: s.parent } : {}),
          rect: s.rect,
          ...(s.run ? { run: s.run } : {}),
          ...(s.current_result ? { current_result: s.current_result } : {}),
          ...(s.result_count ? { result_count: s.result_count } : {}),
          ...(body ? { preview: clip(body, 120) } : {}),
        }
      }
      // 单个元素的摘要放不进一页时（如镜头很多的分镜节点）降级为 brief，分页不会卡在它上面。
      const page = bounded(hits, a.offset, a.limit, (el) => {
        if (a.detail === 'brief') return brief(el)
        const s = summarize(doc, el, false)
        return fitsPage(s) ? s : { ...brief(el), truncated: '摘要过大，用 get_element_field 读取' }
      })
      return {
        total: page.total,
        offset: page.offset,
        ...(page.next_offset !== undefined ? { next_offset: page.next_offset } : {}),
        complete: page.complete,
        elements: page.items,
      }
    }),
})

export const listNodeTypes = defineCapability({
  name: 'list_node_types',
  requiresCanvas: false,
  title: '查看可用节点',
  description:
    '列出可创建节点的类型、用途和输入输出端口。传 type 查看该类型的完整参数 JSON Schema、默认值和已启用的可选模型。model 参数填 ref；可使用 defaults 中的默认模型。',
  group: 'read',
  where: 'doc',
  effect: 'read',
  input: z.object({
    type: z
      .string()
      .optional()
      .describe(
        '指定节点类型时返回完整参数 schema（含必填项、嵌套字段和约束）；不填按页列出节点摘要',
      ),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(60),
  }),
  run: (ctx, a) =>
    ctx.nodes
      .all()
      .filter((n) => !a.type || n.descriptor.type === a.type)
      .slice(a.type ? 0 : a.offset, a.type ? 1 : a.offset + a.limit)
      .map(({ descriptor: d, runnable }) => ({
        type: d.type,
        title: d.title,
        description: d.description,
        runnable,
        inputs: d.inputs,
        outputs: d.outputs,
        version: d.version,
        ...(a.type
          ? {
              params: (d.paramsSchema as { properties?: unknown }).properties,
              params_schema: d.paramsSchema,
              defaults: d.defaults,
              models: d.capability ? ctx.nodes.models(d.capability) : undefined,
            }
          : {}),
      })),
})

export const createNode = defineCapability({
  name: 'create_node',
  title: '新建节点',
  description:
    '新建一个工作流节点（如 plein/image、plein/video、plein/speech、plein/sequence）。可同时把上游元素连到它的输入端口。只建不跑，运行用 run_node。',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  input: z.object({
    type: z.string().describe('节点类型，见 list_node_types'),
    params: z.record(z.string(), z.unknown()).optional().describe('参数，未给的取默认值'),
    name: z.string().max(100).optional().describe('卡片标题，便于在提示词里 @ 引用'),
    inputs: z
      .array(
        z.object({
          from: id.describe('上游元素 id'),
          from_port: z.string().optional().describe('上游输出端口，不填自动选择'),
          to_port: z.string().optional().describe('本节点输入端口，不填按类型自动选择'),
        }),
      )
      .optional(),
    ...position,
  }),
  run: (ctx, a) => {
    const info = ctx.nodes.latest(a.type)
    if (!info) throw new CapabilityError(`没有节点类型 ${a.type}，先用 list_node_types 查看`)
    const { def, descriptor: desc } = info
    const params = { ...desc.defaults, ...a.params }
    const check = def.params.safeParse(params)
    if (!check.success) throw new CapabilityError(`参数不对：${z.prettifyError(check.error)}`)
    return ctx.withDoc((doc) => {
      const node = { ...nodeElementOf(desc, params), name: a.name ?? def.title }
      const inputs = (a.inputs ?? []).map((i) =>
        prepareLink(doc, i.from, i.from_port, a.type, node.ports, i.to_port),
      )
      const elId = placeNew(doc, a, node, ctx.viewport?.())
      const edges = inputs.map((connectInput) => connectInput(elId))
      return { id: elId, element: summarize(doc, need(doc, elId), false), edges }
    })
  },
})

export const createElement = defineCapability({
  name: 'create_element',
  title: '新建元素',
  description:
    '新建非节点元素：markdown（文字笔记 / 剧本）、frame（分组框）、image / video / audio（用已有资产 id 摆到画布上，例如把某个结果单独放出来）。',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  input: z.object({
    kind: z.enum(['markdown', 'frame', 'image', 'video', 'audio']),
    document_type: z
      .literal('script')
      .optional()
      .describe('仅 markdown 可用。创作剧本时填 script，双击可进入剧本编辑器'),
    text: z.string().optional().describe('markdown 正文'),
    asset_id: z.string().optional().describe('image / video / audio 的资产 id'),
    name: z.string().max(100).optional(),
    w: z.number().positive().optional(),
    h: z.number().positive().optional(),
    ...position,
  }),
  run: (ctx, a) => {
    if (a.document_type && a.kind !== 'markdown')
      throw new CapabilityError('只有 Markdown 文档支持剧本模式')
    const script = a.document_type ? scriptDocument(a.text) : undefined
    let size = { w: a.w ?? script?.w ?? 320, h: a.h ?? script?.h ?? 200 }
    if (a.kind === 'frame') size = { w: a.w ?? 800, h: a.h ?? 600 }
    if (a.kind === 'image' || a.kind === 'video' || a.kind === 'audio') {
      if (!a.asset_id) throw new CapabilityError(`${a.kind} 元素需要 asset_id`)
      const meta = ctx.assetMeta(a.asset_id)
      if (!meta) throw new CapabilityError(`资产 ${a.asset_id} 不存在`)
      if (meta.kind !== a.kind) throw new CapabilityError(`资产是 ${meta.kind}，不是 ${a.kind}`)
      size = a.w && a.h ? { w: a.w, h: a.h } : mediaSize(a.kind, meta.width, meta.height)
    }
    return ctx.withDoc((doc) => {
      const elId = placeNew(
        doc,
        a,
        {
          kind: a.kind,
          name: a.name,
          params: script?.params,
          text: a.kind === 'markdown' ? (a.text ?? '') : undefined,
          assetId: a.asset_id,
          ...size,
        },
        ctx.viewport?.(),
      )
      return { id: elId, element: summarize(doc, need(doc, elId), false) }
    })
  },
})

export const updateElementCap = defineCapability({
  name: 'update_element',
  title: '修改元素',
  description:
    '修改元素：节点参数（按键合并，只改给出的键）、名称、Markdown 正文、位置尺寸、所属分组框。改提示词后需要 run_node 才会出新结果。分镜表的镜头逐镜修改请用 edit_shots，不要在这里整表替换 shots。' +
    '换模型不要在 params 里直接写 model：用 set_node_model，它会像界面一样同步校正画幅、分辨率、时长、种子等参数。' +
    '改名会同步所有 @ 引用（与 rename_element 相同），返回里的 renamed 列出被改写的引用数和受影响元素；清空名称（传空字符串）不做同步。',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  input: z.object({
    id,
    params: z.record(z.string(), z.unknown()).optional(),
    name: z.string().max(100).optional(),
    text: z.string().optional().describe('替换 Markdown 正文'),
    x: z.number().optional().describe('世界坐标'),
    y: z.number().optional(),
    w: z.number().positive().optional(),
    h: z.number().positive().optional(),
    parent_id: id.nullable().optional().describe('移入分组框；null 移出到画布根'),
    rotation: z.number().finite().optional(),
    locked: z.boolean().optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .nullable()
      .optional(),
    asset_id: id.optional().describe('替换媒体元素的素材，必须与元素类型相同'),
  }),
  run: (ctx, a) =>
    ctx.withDoc((doc) => {
      const el = need(doc, a.id)
      const warnings: string[] = []
      if (a.asset_id !== undefined) {
        const meta = ctx.assetMeta(a.asset_id)
        if (!meta || meta.kind !== el.kind || !['image', 'video', 'audio'].includes(el.kind))
          throw new CapabilityError('需要与媒体元素类型相同的有效资产')
        if (el.videoSegment)
          throw new CapabilityError(
            '固定视频素材不能直接换 asset_id，请用 edit_sequence 的 replace（action=replace，clip_id 加 video_id）',
          )
      }
      if (a.text !== undefined && el.kind !== 'markdown')
        throw new CapabilityError('只有 markdown 元素有正文')
      if (a.parent_id && need(doc, a.parent_id).kind !== 'frame')
        throw new CapabilityError('parent_id 必须是分组框')
      let commitRename: ReturnType<typeof prepareRename> | undefined
      if (a.name?.trim()) {
        try {
          commitRename = prepareRename(doc, a.id, a.name, a)
        } catch (err) {
          throw new CapabilityError(err instanceof Error ? err.message : String(err))
        }
      }
      if (a.params) {
        if (el.kind !== 'node') throw new CapabilityError('只有节点有参数')
        const def = el.nodeType ? ctx.nodes.latest(el.nodeType)?.def : undefined
        if (def) {
          const check = def.params.safeParse({ ...el.params, ...a.params })
          if (!check.success) throw new CapabilityError(`参数不对：${z.prettifyError(check.error)}`)
        }
        // 直接写模型不会校正依赖它的参数（画幅、分辨率、时长、种子……），提示改用 set_node_model
        const modelKey = el.nodeType
          ? modelParamOf(ctx.nodes.latest(el.nodeType)?.descriptor ?? { paramsSchema: {} })
          : undefined
        if (modelKey && modelKey in a.params && a.params[modelKey] !== el.params?.[modelKey])
          warnings.push(
            `已直接写入 params.${modelKey}，没有校正与模型相关的参数（画幅、分辨率、时长、种子等），运行前可能被模型拒绝。换模型请用 set_node_model。`,
          )
        // 分镜表整表替换也要先补记旧计划基线（和分镜编辑器同一条写入路径），
        // 否则 sync_storyboard 分不清「计划变了」和「用户在节点上改过」
        const { shots, ...rest } = a.params
        if (el.nodeType === STORYBOARD_TYPE && Array.isArray(shots)) {
          doc.ydoc.transact(() => {
            writeStoryboardShots(doc, a.id, shots as never, { replace: true })
            if (Object.keys(rest).length) setParams(doc, a.id, rest)
          }, doc.origin)
        } else setParams(doc, a.id, a.params)
      }
      if (a.text !== undefined) setText(doc, a.id, a.text)
      if (a.parent_id !== undefined) setParent(doc, [a.id], a.parent_id)
      const renamed = commitRename?.()
      const cur = need(doc, a.id)
      const world = doc.worldRect(a.id)!
      updateElement(doc, a.id, {
        ...(a.rotation !== undefined ? { rotation: a.rotation } : {}),
        ...(a.locked !== undefined ? { locked: a.locked } : {}),
        ...(a.color !== undefined ? { color: a.color ?? undefined } : {}),
        ...(a.asset_id !== undefined ? { assetId: a.asset_id } : {}),
        ...(a.name !== undefined && !a.name.trim() ? { name: a.name } : {}),
        ...(a.x !== undefined ? { x: Math.round(cur.x + a.x - world.x) } : {}),
        ...(a.y !== undefined ? { y: Math.round(cur.y + a.y - world.y) } : {}),
        ...(a.w !== undefined ? { w: Math.round(a.w) } : {}),
        ...(a.h !== undefined ? { h: Math.round(a.h) } : {}),
      })
      return {
        ...summarize(doc, need(doc, a.id), false),
        ...(renamed ? { renamed: { references: renamed.references, elements: renamed.ids } } : {}),
        ...(warnings.length ? { warnings } : {}),
      }
    }),
})

export const renameElementCap = defineCapability({
  name: 'rename_element',
  title: '重命名元素',
  description:
    '给元素改名，并同步所有引用它的 @名称（提示词、节点文本、分镜角色与对白、参考绑定），与界面重命名相同；已固化的历史输入和来源记录不改。名称 1–200 字，不能含换行或 @。' +
    '返回 references（改写的引用数）和 elements（受影响的其他元素 id）。同名元素会按序号消歧（@名称#2），改名后可能让别处的引用变成 #n。',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  input: z.object({ id: id.describe('要改名的元素'), name: z.string().min(1).max(200) }),
  run: (ctx, a) =>
    ctx.withDoc((doc) => {
      need(doc, a.id)
      try {
        const out = renameElement(doc, a.id, a.name)
        return { id: a.id, name: a.name.trim(), references: out.references, elements: out.ids }
      } catch (err) {
        throw new CapabilityError(err instanceof Error ? err.message : String(err))
      }
    }),
})

export const connectCap = defineCapability({
  name: 'connect',
  title: '连线',
  description:
    '把上游元素的输出连到节点的输入端口。端口不填时按类型自动匹配；单输入端口会替换已有连线。',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  input: z.object({
    from: id,
    from_port: z.string().optional(),
    to: id,
    to_port: z.string().optional(),
  }),
  run: (ctx, a) => ctx.withDoc((doc) => link(doc, a.from, a.from_port, a.to, a.to_port)),
})

export const disconnect = defineCapability({
  name: 'disconnect',
  title: '断开连线',
  description: '删除连线（连线 id 见 get_canvas 的 edges）。',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  input: z.object({ edge_ids: z.array(id).min(1) }),
  run: (ctx, { edge_ids }) =>
    ctx.withDoc((doc) => {
      removeEdges(doc, edge_ids)
      return '已删除'
    }),
})

function deleteSelection(doc: PleinDoc, ids: string[], approved?: ReadonlySet<string>) {
  for (const i of ids) need(doc, i)
  if (approved) {
    const current = deletionTargets(doc, ids)
    if (current.size !== approved.size || [...current].some((id) => !approved.has(id)))
      throw new CapabilityError('删除范围已变化，请重新查看并确认')
  }
  return `已删除 ${deleteElements(doc, ids)} 个元素`
}

export const deleteElementsCap = defineCapability({
  name: 'delete_elements',
  title: '删除',
  description: '删除元素（连同相关连线；删除分组框会删掉里面的内容）。只删用户要求删的东西。',
  group: 'edit',
  where: 'doc',
  effect: 'destructive',
  // 删本轮自己建的不问；删用户已有的要问，范围写进确认（always 模式下同样不问自建的）
  approval: (a, ctx, { changes }) => {
    const ids = ctx.withDoc((doc) => {
      const targets = deletionTargets(doc, a.ids)
      for (const id of a.ids) targets.add(id)
      return [...targets].filter((i) => !changes.createdThisTurn(i))
    })
    // 删本轮自建的东西任何模式都不问（显式豁免，仅此能力使用）
    if (!ids.length) return { exempt: '本轮新建' }
    return { reason: `删除你已有的 ${ids.length} 个元素`, ids }
  },
  input: z.object({ ids: z.array(id).min(1) }),
  prepare: ({ ids }, ctx) => {
    const approved = ctx.withDoc((doc) => deletionTargets(doc, ids))
    return {
      serialize: true,
      run: async () => ctx.withDoc((doc) => deleteSelection(doc, ids, approved)),
    }
  },
  run: (ctx, { ids }) => ctx.withDoc((doc) => deleteSelection(doc, ids)),
})

export const adopt = defineCapability({
  name: 'adopt_result',
  title: '采用结果',
  description: '把节点的某个历史结果设为当前采用的结果（卡片显示它，下游读取它）。',
  group: 'edit',
  where: 'doc',
  effect: 'edit',
  input: z.object({ id, result_id: id.nullable().describe('null 恢复默认采用规则（最新候选）') }),
  run: (ctx, { id, result_id }) =>
    ctx.withDoc((doc) => {
      const el = need(doc, id)
      if (result_id !== null && !el.results?.some((r) => r.id === result_id))
        throw new CapabilityError(`节点没有结果 ${result_id}`)
      if (result_id !== null && isRejectedResult(el, result_id))
        throw new CapabilityError(
          'blocked: 这个候选已被判为不通过（判废），不能采用；用户改了审片结论后才能采用',
        )
      // 明确的人工采用：走统一入口，独立一步撤销，并写下版本记号。
      adoptResultManually(doc, id, result_id)
      return '已采用'
    }),
})

export const deleteResults = defineCapability({
  name: 'delete_results',
  title: '删除历史结果',
  description:
    '删除节点生成历史里的候选结果记录（与历史面板的删除一致）。只删画布里的记录，不删素材文件；删到节点当前采用的结果时，节点回到「尚未采用」，不会自动换成别的候选。可在本轮撤销。正在被固定剪辑精确引用的候选（含其关联输出）会保留、不删除，需先在固定片段里替换素材。先用 get_element 看 results 里的 id；返回 removed 个数、current_changed（是否改变了节点当前输出）、kept_fixed（因固定引用而保留的候选与占用它的片段）和没找到的 id。',
  group: 'edit',
  where: 'doc',
  effect: 'destructive',
  approval: () => ({ reason: '删除生成历史里的结果记录', ids: [] }),
  input: z.object({
    id,
    result_ids: z.array(id).min(1).max(200).describe('要删除的结果 id，来自节点的 results'),
  }),
  run: (ctx, { id, result_ids }) =>
    ctx.withDoc((doc) => {
      const el = need(doc, id)
      const have = new Set((el.results ?? []).map((r) => r.id))
      const missing = result_ids.filter((r) => !have.has(r))
      const present = new Set(result_ids.filter((r) => have.has(r)))
      if (!present.size)
        throw new CapabilityError(
          `节点 ${id} 没有这些结果：${missing.join('、')}，先用 get_element 查看 results`,
        )
      const outcome = removeResultsWithReceipt(
        doc,
        [...present].map((resultId) => ({ elementId: id, resultId })),
        { canvasId: ctx.canvasId },
      )
      // current_changed 要按实际会删掉的集合算：受固定保护而保留下来的采用项
      // 前后都还在，不能让 Agent / MCP 告诉用户「当前采用已改变」。
      const keptIds = new Set(outcome.kept.map((k) => k.resultId))
      const removedIds = new Set([...present].filter((id) => !keptIds.has(id)))
      const currentChanged = removalChangesCurrent(el, removedIds)
      if (!outcome.removed && outcome.kept.length)
        throw new CapabilityError(
          `这些结果仍被固定剪辑使用（${outcome.kept
            .map((k) => k.holders.map((h) => h.segmentId).join('、'))
            .join('；')}），已保留；请先在固定片段里替换素材`,
        )
      return {
        removed: outcome.removed,
        current_changed: currentChanged,
        ...(outcome.kept.length
          ? {
              kept_fixed: outcome.kept.map((k) => ({
                result_id: k.resultId,
                held_by: k.holders.map((h) => ({
                  element_id: h.holderId,
                  segment_id: h.segmentId,
                  ...(h.clipInstanceId ? { clip_instance_id: h.clipInstanceId } : {}),
                })),
              })),
            }
          : {}),
        ...(missing.length ? { not_found: missing } : {}),
      }
    }),
})

/** 画布读写的全部能力，顺序即工具列表顺序 */
export const canvasCapabilities = [
  getCanvas,
  getElement,
  findElements,
  listNodeTypes,
  createNode,
  createElement,
  updateElementCap,
  renameElementCap,
  connectCap,
  disconnect,
  deleteElementsCap,
  adopt,
  deleteResults,
]
