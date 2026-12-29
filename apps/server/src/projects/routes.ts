import { API, CreateProject, UpdateProject } from '@plein/protocol'
import { Hono } from 'hono'
import { parseJsonBody } from '../http/validation'
import type { AuthEnv } from '../auth'
import type { MediaIndex } from '../media-index/service'
import {
  deleteProject,
  getProject,
  insertProjectWithCanvas,
  listCanvases,
  listProjects,
  updateProjectTitle,
} from '../storage/canvases'
import type { DB } from '../storage/db'
import type { Previewer } from '../storage/previews'
import type { Rooms } from '../sync/rooms'

/** 项目：列表、新建（同时建第一张画布）、改名、删除（其下画布一并删除，资产库条目保留） */
export function projectRoutes(db: DB, rooms: Rooms, preview: Previewer, mediaIndex: MediaIndex) {
  const notFound = { error: 'not_found', message: '项目不存在' }

  return new Hono<AuthEnv>()
    .get(API.projects, async (c) => {
      const owner = c.var.principal.id
      const rows = listProjects(db, owner)
      const covers = await preview.projectCovers(owner)
      return c.json(rows.map((r) => ({ ...r, covers: covers.get(r.id) ?? [] })))
    })
    .post(API.projects, async (c) => {
      const body = await parseJsonBody(c.req, CreateProject, 'invalid-json-or-null')
      if (!body.success) return c.json({ error: 'invalid', message: body.error.message }, 400)
      const owner = c.var.principal.id
      const id = insertProjectWithCanvas(db, owner, body.data.title)
      return c.json(getProject(db, owner, id)!, 201)
    })
    .get('/api/projects/:id', (c) => {
      const owner = c.var.principal.id
      const row = getProject(db, owner, c.req.param('id'))
      return row ? c.json(row) : c.json(notFound, 404)
    })
    .get('/api/projects/:id/canvases', (c) => {
      const owner = c.var.principal.id
      const id = c.req.param('id')
      if (!getProject(db, owner, id)) return c.json(notFound, 404)
      return c.json(listCanvases(db, owner, id))
    })
    .patch('/api/projects/:id', async (c) => {
      const body = await parseJsonBody(c.req, UpdateProject)
      if (!body.success) return c.json({ error: 'invalid', message: body.error.message }, 400)
      const owner = c.var.principal.id
      const id = c.req.param('id')
      const changed = updateProjectTitle(db, owner, id, body.data.title)
      return changed ? c.json(getProject(db, owner, id)!) : c.json(notFound, 404)
    })
    .delete('/api/projects/:id', (c) => {
      const owner = c.var.principal.id
      const id = c.req.param('id')
      const ids = listCanvases(db, owner, id).map((cv) => cv.id)
      const deleted = deleteProject(db, owner, id)
      if (!deleted) return c.json(notFound, 404)
      for (const cv of ids) rooms.drop(cv)
      mediaIndex.dropProjectSafely(owner, id)
      return c.body(null, 204)
    })
}
