import { z } from 'zod'

const id = z.string().min(1)
const port = z.tuple([id, id])
const element = z.looseObject({
  id,
  kind: z
    .enum(['image', 'video', 'audio', 'markdown', 'node', 'frame', 'text'])
    .overwrite((kind) => (kind === 'text' ? 'markdown' : kind)),
  // 旧模板可能只提供 id、kind，省略的 parentId 明确表示根。
  parentId: id.nullable().default(null),
  x: z.number().default(0),
  y: z.number().default(0),
  w: z.number().positive().default(320),
  h: z.number().positive().default(180),
  rotation: z.number().optional(),
  locked: z.boolean().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
})

/** 用户存的模板：Frame 和里面的元素、内部连线，格式同复制粘贴（ClipboardData） */
export const TemplateData = z
  .object({
    plein: z.literal(1),
    elements: z.array(element).min(1).max(500),
    edges: z
      .array(z.looseObject({ id, from: port, to: port, order: z.string().optional() }))
      .max(2000),
    extensions: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine(({ elements, edges }, ctx) => {
    const byId = new Map(elements.map((item) => [item.id, item]))
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
    if (byId.size !== elements.length) return issue('模板元素标识重复')
    const checked = new Set<string>()
    for (const item of elements) {
      const path = new Set<string>()
      let current = item
      while (!checked.has(current.id)) {
        if (path.has(current.id)) return issue('模板分组层级存在循环')
        path.add(current.id)
        if (current.parentId === null) break
        const parent = byId.get(current.parentId)
        if (parent?.kind !== 'frame') return issue('模板元素所属的分组框不存在')
        current = parent
      }
      for (const key of path) checked.add(key)
    }
    if (new Set(edges.map((e) => e.id)).size !== edges.length) return issue('模板连线标识重复')
    if (edges.some((e) => !byId.has(e.from[0]) || !byId.has(e.to[0])))
      return issue('模板连线引用了不存在的元素')
  })
export const CreateTemplate = z.object({
  title: z.string().trim().min(1).max(60),
  data: TemplateData,
})
export interface UserTemplate {
  id: string
  title: string
  createdAt: number
  data: z.input<typeof TemplateData>
}
