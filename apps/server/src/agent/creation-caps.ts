import { capabilityFor, CapabilityError } from '@plein/capabilities'
import type { Asset } from '@plein/protocol'
import { z } from 'zod'
import { readWorkspace } from '../creation/directory'
import { attach, inputs, lookup, merge, status } from '../creation/workspace'
import { importSource } from '../files/services'
import type { ServerContext } from './tool-registry'

const cap = capabilityFor<ServerContext>()
const base = { where: 'server', group: 'project' } as const
const key = z.string().min(1).max(200)
const path = z.string().min(1).max(4096)
function local(ctx: ServerContext) {
  const files = ctx.env.files
  if (!files?.local) throw new CapabilityError('创作目录仅在本机模式可用')
  return { ...files, local: files.local }
}
const workspace = cap({
  ...base,
  name: 'import_creation_workspace',
  title: '导入或同步创作目录',
  effect: 'edit',
  description:
    '读取本机即梦短剧目录 story、cast、shots、out，按 key 增量建卡、连线和追加候选。保留人工修改与选片，不删除。一个画布对应一个目录。',
  input: z.object({ path }),
  run: async (ctx, a) => {
    const f = local(ctx)
    const { root, entries } = await readWorkspace(f.local, a.path)
    const assets = new Map<string, Asset>()
    for (const e of entries) {
      if (!e.path) continue
      const asset = await importSource(ctx.env.assets, f, ctx.env.ownerId, { path: e.path })
      if (asset.kind !== e.kind) throw new CapabilityError('文件类型不符 ' + e.key)
      assets.set(e.key, asset)
    }
    return ctx.withDoc((doc) => merge(doc, root, entries, assets, ctx.env.canvasId))
  },
})
const results = cap({
  ...base,
  name: 'attach_external_results',
  title: '回填外部生成结果',
  effect: 'edit',
  description:
    '按创作目录 key 将 OpenAI MCP 生成图或即梦成片的本机文件追加到对应节点。按内容去重，已有选片不变。revision 可传 get_generation_inputs 返回的版本；导入期间输入变化会自动中止。',
  input: z.object({
    items: z
      .array(z.object({ key, path, revision: z.string().optional() }))
      .min(1)
      .max(50),
  }),
  run: async (ctx, a) => {
    const f = local(ctx)
    const baseline = ctx.withDoc((doc) =>
      a.items.map((item) => ({
        key: item.key,
        revision: inputs(doc, item.key).revision,
      })),
    )
    for (const item of a.items) {
      const expected = baseline.find((b) => b.key === item.key)?.revision
      if (item.revision && item.revision !== expected)
        throw new CapabilityError('生成输入已变化 ' + item.key)
    }
    const staged: Array<(typeof a.items)[number] & { asset: Asset }> = []
    for (const item of a.items)
      staged.push({
        ...item,
        asset: await importSource(ctx.env.assets, f, ctx.env.ownerId, { path: item.path }),
      })
    return ctx.withDoc((doc) => {
      if (doc.readOnly) throw new CapabilityError('画布只读')
      for (const item of staged) {
        const el = lookup(doc, item.key)
        if (el.locked || el.ports?.outputs[0]?.type !== item.asset.kind)
          throw new CapabilityError('节点锁定或素材类型不符 ' + item.key)
        const expected = baseline.find((b) => b.key === item.key)?.revision
        if (inputs(doc, item.key).revision !== expected)
          throw new CapabilityError('生成输入已变化 ' + item.key)
      }
      return doc.ydoc.transact(
        () =>
          staged.map(({ key, asset }) => ({
            key,
            assetId: asset.id,
            added: attach(doc, lookup(doc, key), asset, ctx.env.canvasId),
          })),
        doc.origin,
      )
    })
  },
})
const generation = cap({
  ...base,
  name: 'get_generation_inputs',
  title: '读取创作节点输入',
  effect: 'read',
  description:
    '按 cast/名称.造型 或 E01/S01 返回提示词、时长、参考图别名、采用素材 ID、缺失项和装配版本。用 download_asset 的 save_to 取出采用图。',
  input: z.object({ key }),
  run: async (ctx, a) => ctx.withDoc((doc) => inputs(doc, a.key)),
})
const progress = cap({
  ...base,
  name: 'get_production_status',
  title: '查看创作目录进度',
  effect: 'read',
  description: '列出本画布的创作目录条目、采用素材、候选数及缺少的参考，便于继续制作。',
  input: z.object({
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  run: async (ctx, a) =>
    ctx.withDoc((doc) => {
      const rows = status(doc)
      return { total: rows.length, items: rows.slice(a.offset, a.offset + a.limit) }
    }),
})
export const creationCapabilities = [workspace, results, generation, progress]
