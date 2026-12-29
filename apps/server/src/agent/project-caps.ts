import { capabilityFor, CapabilityError } from '@plein/capabilities'
import { API, type Canvas, type Project } from '@plein/protocol'
import { z } from 'zod'
import { callInternal } from './internal-api'
import { sendViewAction } from './ui-bridge'
import type { ServerContext } from './tools'

const cap = capabilityFor<ServerContext>()
const id = z.string().min(1).max(200)
const title = z.string().trim().min(1).max(200)
const page = {
  offset: z.number().int().min(0).default(0).describe('跳过前多少条，用于翻页'),
  limit: z.number().int().min(1).max(200).default(50).describe('最多返回多少条'),
}
const titleQuery = z
  .string()
  .trim()
  .max(200)
  .optional()
  .describe('按标题包含的文字筛选，忽略大小写，在分页前匹配')
const matchesTitle = (title: string, query?: string) =>
  !query || title.toLowerCase().includes(query.toLowerCase())
const iso = (ms: number) => new Date(ms).toISOString()
const PROJECT_PATH = /^\/api\/projects\/[^/]+$/
const CANVAS_PATH = /^\/api\/canvases\/[^/]+$/
const CANVAS_DUPLICATE_PATH = /^\/api\/canvases\/[^/]+\/duplicate$/
const HINT_PROJECT = '先用 list_projects 查询项目 id'
const HINT_CANVAS = '先用 list_canvases 查询画布 id'
const openPath = (canvasId: string) => `/#/c/${encodeURIComponent(canvasId)}`

/**
 * 不依赖「当前画布」的能力：外部 MCP 不为它们追加 canvas_id，也不要求画布存在
 *（空工作区里也要能新建项目）。
 */
export const workspaceToolNames = new Set<string>()
const workspace = <T extends { name: string }>(definition: T): T => {
  workspaceToolNames.add(definition.name)
  return definition
}

export const listProjects = workspace(
  cap({
    name: 'list_projects',
    title: '列出项目',
    group: 'project',
    where: 'server',
    effect: 'read',
    description:
      '按标题 query 搜索项目，省略则列出全部。total 为匹配项目数，最近改过的在前：id、标题、画布数、最近修改时间、最近画布 id。项目是一部片子的容器，下面挂多张画布。条数等于 limit 时可能还有更多，把 offset 加上 limit 继续翻页。',
    input: z.object({ ...page, query: titleQuery }),
    run: async (ctx, a) => {
      const rows = await callInternal<Project[]>(ctx, {
        method: 'GET',
        path: API.projects,
        pathname: /^\/api\/projects$/,
      })
      const matches = rows.filter((p) => matchesTitle(p.title, a.query))
      const items = matches.slice(a.offset, a.offset + a.limit).map((p) => ({
        id: p.id,
        title: p.title,
        canvases: p.canvases,
        updated_at: iso(p.updatedAt),
        last_canvas_id: p.lastCanvasId,
      }))
      return {
        total: matches.length,
        items,
        ...(a.offset + items.length < matches.length
          ? { next_offset: a.offset + items.length }
          : {}),
      }
    },
  }),
)

export const createProject = workspace(
  cap({
    name: 'create_project',
    title: '新建项目',
    group: 'project',
    where: 'server',
    effect: 'edit',
    description:
      '新建项目，同时建好它的第一张空画布，返回 project_id 和 canvas_id。之后用 canvas_id 作为其它工具的画布参数操作它；项目下想要更多画布用 create_canvas。',
    input: z.object({ title: title.default('未命名项目') }),
    run: async (ctx, a) => {
      const p = await callInternal<Project>(ctx, {
        method: 'POST',
        path: API.projects,
        pathname: /^\/api\/projects$/,
        body: { title: a.title },
      })
      return { project_id: p.id, title: p.title, canvas_id: p.lastCanvasId }
    },
  }),
)

export const renameProject = workspace(
  cap({
    name: 'rename_project',
    title: '重命名项目',
    group: 'project',
    where: 'server',
    effect: 'edit',
    description: '修改项目标题。项目 id 来自 list_projects。',
    input: z.object({ project_id: id, title }),
    run: async (ctx, a) => {
      const p = await callInternal<Project>(
        ctx,
        {
          method: 'PATCH',
          path: API.project(a.project_id),
          pathname: PROJECT_PATH,
          body: { title: a.title },
        },
        HINT_PROJECT,
      )
      return { project_id: p.id, title: p.title }
    },
  }),
)

const PROJECT_DELETE = '删除项目及其下全部画布（不能撤销，资产库条目保留）'
export const deleteProject = workspace(
  cap({
    name: 'delete_project',
    title: '删除项目',
    group: 'project',
    where: 'server',
    effect: 'destructive',
    approval: () => ({ reason: PROJECT_DELETE, ids: [] }),
    description:
      '永久删除一个项目和它下面的全部画布（不能撤销；资产库条目保留）。先用 list_projects 和 list_canvases 确认要删的是哪个、里面有什么，并让用户明确同意后再调用。不能删除本会话正在操作的画布所在的项目。',
    input: z.object({ project_id: id }),
    run: async (ctx, a) => {
      if (ctx.env.canvasId) {
        const inside = await callInternal<Canvas[]>(
          ctx,
          {
            method: 'GET',
            path: API.projectCanvases(a.project_id),
            pathname: /^\/api\/projects\/[^/]+\/canvases$/,
          },
          HINT_PROJECT,
        )
        if (inside.some((c) => c.id === ctx.env.canvasId))
          throw new CapabilityError('这个项目包含本会话正在操作的画布，不能删除')
      }
      await callInternal(
        ctx,
        { method: 'DELETE', path: API.project(a.project_id), pathname: PROJECT_PATH },
        HINT_PROJECT,
      )
      return { deleted: a.project_id }
    },
  }),
)

export const listCanvases = workspace(
  cap({
    name: 'list_canvases',
    title: '列出画布',
    group: 'project',
    where: 'server',
    effect: 'read',
    description:
      '按标题 query 搜索画布，可用 project_id 限定项目。最近修改的在前，viewing 标记当前画布。返回 id 和可在 Plein 打开的相对链接 open_path。条数等于 limit 时可增加 offset 续页；向其他工具传 canvas_id 即可操作搜索到的画布。',
    input: z.object({
      project_id: id.optional().describe('只列出这个项目下的画布；不填列出全部'),
      query: titleQuery,
      ...page,
    }),
    run: async (ctx, a) => {
      const [canvases, projects] = await Promise.all([
        callInternal<Canvas[]>(ctx, {
          method: 'GET',
          path: a.project_id
            ? `${API.canvases}?projectId=${encodeURIComponent(a.project_id)}`
            : API.canvases,
          pathname: /^\/api\/canvases$/,
        }),
        callInternal<Project[]>(ctx, {
          method: 'GET',
          path: API.projects,
          pathname: /^\/api\/projects$/,
        }),
      ])
      const titles = new Map(projects.map((p) => [p.id, p.title]))
      return canvases
        .filter((c) => matchesTitle(c.title, a.query))
        .slice(a.offset, a.offset + a.limit)
        .map((c) => ({
          id: c.id,
          open_path: openPath(c.id),
          title: c.title,
          project_id: c.projectId,
          project_title: titles.get(c.projectId),
          updated_at: iso(c.updatedAt),
          ...(c.elements === undefined ? {} : { elements: c.elements }),
          ...(c.id === ctx.env.canvasId ? { viewing: true } : {}),
        }))
    },
  }),
)

export const openCanvas = workspace(
  cap({
    name: 'open_canvas',
    title: '打开画布',
    group: 'ui',
    where: 'client',
    effect: 'edit',
    description:
      '用户要求切换画布时调用。向最近活跃的画布窗口发送导航，保留未保存内容的离开确认。没有可接收的窗口时返回相对链接。只需读取或编辑目标时，直接向其他工具传 canvas_id。',
    input: z.object({
      canvas_id: id,
      from_canvas_id: id.optional().describe('从指定画布的活跃窗口打开；默认使用当前窗口'),
    }),
    run: async (ctx, a) => {
      const target = await callInternal<Canvas>(
        ctx,
        { method: 'GET', path: API.canvas(a.canvas_id), pathname: CANVAS_PATH },
        HINT_CANVAS,
      )
      if (a.from_canvas_id && a.from_canvas_id !== ctx.env.canvasId)
        await callInternal<Canvas>(
          ctx,
          { method: 'GET', path: API.canvas(a.from_canvas_id), pathname: CANVAS_PATH },
          HINT_CANVAS,
        )
      ctx.env.execution?.assertOpen()
      const sent = sendViewAction(ctx.env.rooms, a.from_canvas_id ?? ctx.env.canvasId, {
        action: 'open_canvas',
        id: target.id,
      })
      return {
        status: sent ? 'sent' : 'link_only',
        canvas_id: target.id,
        title: target.title,
        open_path: openPath(target.id),
      }
    },
  }),
)

export const createCanvas = workspace(
  cap({
    name: 'create_canvas',
    title: '新建画布',
    group: 'project',
    where: 'server',
    effect: 'edit',
    description:
      '在指定项目下新建一张空画布，返回 canvas_id。不填 project_id 会新建一个同名的新项目来放它；想放进已有项目先用 list_projects 取 id。',
    input: z.object({
      title: title.default('未命名画布'),
      project_id: id.optional().describe('建在哪个项目下；不填则新建同名项目'),
    }),
    run: async (ctx, a) => {
      const c = await callInternal<Canvas>(
        ctx,
        {
          method: 'POST',
          path: API.canvases,
          pathname: /^\/api\/canvases$/,
          body: { title: a.title, ...(a.project_id ? { projectId: a.project_id } : {}) },
        },
        HINT_PROJECT,
      )
      return { canvas_id: c.id, title: c.title, project_id: c.projectId }
    },
  }),
)

export const renameCanvas = workspace(
  cap({
    name: 'rename_canvas',
    title: '重命名画布',
    group: 'project',
    where: 'server',
    effect: 'edit',
    description: '修改画布标题。画布 id 来自 list_canvases。',
    input: z.object({ canvas_id: id, title }),
    run: async (ctx, a) => {
      const c = await callInternal<Canvas>(
        ctx,
        {
          method: 'PATCH',
          path: API.canvas(a.canvas_id),
          pathname: CANVAS_PATH,
          body: { title: a.title },
        },
        HINT_CANVAS,
      )
      return { canvas_id: c.id, title: c.title }
    },
  }),
)

export const duplicateCanvas = workspace(
  cap({
    name: 'duplicate_canvas',
    title: '复制画布',
    group: 'project',
    where: 'server',
    effect: 'edit',
    description:
      '复制一张画布（元素、连线、分镜、序列和已有结果都带上；检查点、撤销历史、智能体会话不带，素材文件共享不复制），返回新画布的 canvas_id。默认放在原项目、标题加「副本」；可用 project_id 放进别的项目。画布 id 来自 list_canvases。',
    input: z.object({
      canvas_id: id,
      title: title.optional().describe('新画布标题；不填用「原标题 副本」'),
      project_id: id.optional().describe('放进哪个项目；不填放在原项目'),
    }),
    run: async (ctx, a) => {
      const c = await callInternal<Canvas>(
        ctx,
        {
          method: 'POST',
          path: API.canvasDuplicate(a.canvas_id),
          pathname: CANVAS_DUPLICATE_PATH,
          body: {
            ...(a.title ? { title: a.title } : {}),
            ...(a.project_id ? { projectId: a.project_id } : {}),
          },
        },
        `${HINT_CANVAS}；${HINT_PROJECT}`,
      )
      return { canvas_id: c.id, title: c.title, project_id: c.projectId }
    },
  }),
)

export const moveCanvas = workspace(
  cap({
    name: 'move_canvas',
    title: '移动画布',
    group: 'project',
    where: 'server',
    effect: 'edit',
    description:
      '把画布移到另一个项目，画布内容不变。画布 id 来自 list_canvases，项目 id 来自 list_projects。',
    input: z.object({ canvas_id: id, project_id: id }),
    run: async (ctx, a) => {
      const c = await callInternal<Canvas>(
        ctx,
        {
          method: 'PATCH',
          path: API.canvas(a.canvas_id),
          pathname: CANVAS_PATH,
          body: { projectId: a.project_id },
        },
        `${HINT_CANVAS}；${HINT_PROJECT}`,
      )
      return { canvas_id: c.id, project_id: c.projectId }
    },
  }),
)

const CANVAS_DELETE = '删除画布及其全部内容（不能撤销）'
export const deleteCanvas = workspace(
  cap({
    name: 'delete_canvas',
    title: '删除画布',
    group: 'project',
    where: 'server',
    effect: 'destructive',
    approval: () => ({ reason: CANVAS_DELETE, ids: [] }),
    description:
      '永久删除一张画布和里面的全部内容（不能撤销）。先用 list_canvases 确认画布 id，并让用户明确同意后再调用。不能删除本会话正在操作的画布；项目里的最后一张画布也可以删，项目本身保留。',
    input: z.object({ canvas_id: id }),
    run: async (ctx, a) => {
      if (ctx.env.canvasId && a.canvas_id === ctx.env.canvasId)
        throw new CapabilityError('不能删除本会话正在操作的画布')
      await callInternal(
        ctx,
        { method: 'DELETE', path: API.canvas(a.canvas_id), pathname: CANVAS_PATH },
        HINT_CANVAS,
      )
      return { deleted: a.canvas_id }
    },
  }),
)

export const projectCapabilities = [
  listProjects,
  createProject,
  renameProject,
  deleteProject,
  listCanvases,
  openCanvas,
  createCanvas,
  renameCanvas,
  duplicateCanvas,
  moveCanvas,
  deleteCanvas,
]
