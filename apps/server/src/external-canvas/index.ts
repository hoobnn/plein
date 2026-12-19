import { Hono } from 'hono'
import type { AssetStore } from '../assets/store'
import type { AuthEnv } from '../auth'
import type { Config } from '../config'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { externalAuthRoutes } from './auth-routes'
import { externalChannels } from './channels'
import { creationRoutes } from './creation-routes'
import { externalMediaRoutes } from './media-routes'
import { ProjectQueue } from './project-queue'
import { externalCanvasRoutes } from './routes'

/** 一个本地服务共用项目队列、登录会话和渠道实例。仅用户界面可以发起登录。 */
export function onlineCanvas({
  db,
  rooms,
  assets,
  config,
}: {
  db: DB
  rooms: Rooms
  assets: AssetStore
  config: Pick<Config, 'dataDir' | 'maxUpload'>
}) {
  const { maxUpload } = config
  const adapters = externalChannels(config.dataDir, maxUpload)
  const queue = new ProjectQueue()
  const routes = new Hono<AuthEnv>()
  routes.route('/', externalCanvasRoutes(db, rooms, queue, adapters.canvas))
  routes.route('/', externalMediaRoutes(db, rooms, assets, maxUpload, adapters.media, queue))
  routes.route('/', externalAuthRoutes(db, adapters.auth))

  const internal = new Hono<AuthEnv>()
  internal.use('/api/canvases/:canvas/external/auth/:action', async (c, next) => {
    if (c.req.param('action') !== 'status') return c.notFound()
    await next()
  })
  internal.route('/', creationRoutes(db, rooms, assets, maxUpload, queue, adapters.channels))
  internal.route('/', routes)
  return { routes, internal, close: adapters.close }
}
