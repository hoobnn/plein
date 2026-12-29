import { MediaLibraryQuery, RemoveMedia } from '@plein/protocol'
import { Hono } from 'hono'
import type { AuthEnv } from '../auth'
import { parseJsonBody, validationMessage } from '../http/validation'
import { MediaIndexError, type MediaIndex } from './service'

export function mediaLibraryRoutes(index: MediaIndex) {
  const app = new Hono<AuthEnv>()
  app.onError((error, c) => {
    if (error instanceof MediaIndexError)
      return c.json(
        { error: error.code, message: error.message },
        error.code === 'not_found' ? 404 : error.code === 'media_index_building' ? 503 : 400,
      )
    throw error
  })
  app.get('/api/assets', (c) => {
    const query = MediaLibraryQuery.safeParse(c.req.query())
    if (!query.success) return c.json({ error: 'invalid', message: query.error.message }, 400)
    return c.json(index.list(c.var.principal.id, query.data))
  })
  app.post('/api/assets/removal', async (c) => {
    const body = await parseJsonBody(c.req, RemoveMedia)
    if (!body.success)
      return c.json({ error: 'invalid', message: validationMessage(body.error) }, 400)
    const ids = index.setRemoved(c.var.principal.id, body.data.ids, body.data.removed)
    if (body.data.returnChanged) return c.json({ ids })
    return c.body(null, 204)
  })
  app.get('/api/assets/:id/sources', (c) => {
    const query = MediaLibraryQuery.pick({ cursor: true, limit: true }).safeParse(c.req.query())
    if (!query.success) return c.json({ error: 'invalid', message: query.error.message }, 400)
    return c.json(index.sources(c.var.principal.id, c.req.param('id'), query.data))
  })
  return app
}
