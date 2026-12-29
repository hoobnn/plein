import { onlineCanvas } from './external-canvas'
import { DATA_DIRECTORY_MARKER } from '@plein/protocol/local-server'
import { MotionPreviews } from './motion/preview'
import { motionRoutes } from './motion/routes'
import { subtitleRoutes } from './subtitles/routes'
import { applyPendingRestore } from './maintenance/pending-restore'
import { holdRestoredJobs } from './maintenance/restored-jobs'
import { createMaintenanceService, type MaintenanceService } from './maintenance/service'
import { directoryRoutes } from './projects/directory-routes'
import { ProjectDirectories } from './projects/directory'
import { maintenanceRoutes } from './maintenance/routes'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { agentMcpRoute, agentRoutes } from './agent/routes'
import { capabilityRoutes } from './agent/cap-routes'
import { registerExternalCanvasTools } from './agent/tool-registry'
import { ExternalMcp } from './mcp/external'
import { fileRoutes } from './files/routes'
import { localAccess } from './files/local-path'
import type { FileServices } from './files/services'
import { FileTickets } from './files/tickets'
import { mcpRoutes } from './mcp/routes'
import { AgentSessions } from './agent/sessions'
import { setSubtitleFont } from './assets/fonts'
import { setMediaTools } from './assets/media'
import { AssetStore } from './assets/store'
import { type AuthEnv, createAuth } from './auth'
import { LOOPBACK, type Config } from './config'
import { assetRoutes } from './assets/routes'
import { canvasRoutes } from './canvases/routes'
import { previewer } from './storage/previews'
import { compressRemote } from './http/compress'
import { desktopGuard, originGuard } from './http/guard'
import { LibraryStore } from './library/store'
import { libraryRoutes } from './library/routes'
import { VoiceStore } from './voices/store'
import { voiceRoutes } from './voices/routes'
import { librarySyncRoutes } from './library/sync'
import { mediaRoutes } from './assets/media-routes'
import { projectRoutes } from './projects/routes'
import { packageRoutes } from './projects/package-routes'
import { builtinPlugins } from './plugins/builtin'
import { ProviderConfigStore } from './plugins/config-store'
import { PluginHost } from './plugins/host'
import { PluginRegistry } from './plugins/registry'
import { ExternalPlugins } from './plugins/external'
import { localPluginRoutes, pluginRoutes } from './plugins/routes'
import { PluginInstaller } from './plugins/install'
import { pluginInstallRoutes } from './plugins/install-routes'
import { runRoutes } from './runs/routes'
import { EditPlans } from './runs/edit-plan'
import { NodeRuns } from './runs/runs'
import { type DB, openDb } from './storage/db'
import { lockDataDirectory } from './storage/data-lock'
import { loadSecrets, type Secrets } from './storage/secrets'
import { Rooms, sqliteDocStore } from './sync/rooms'
import { syncRoutes } from './sync/routes'
import { readSyncEpoch, requireSyncEpoch } from './sync/epoch'
import { presetRoutes } from './prompt/preset-routes'
import { presetImageRoutes } from './prompt/preset-image-routes'
import { listPresetEdits } from './prompt/preset-store'
import { promptRoutes } from './prompt/routes'
import { templateRoutes } from './templates/routes'
import { createMediaIndex, type MediaIndex } from './media-index/service'
import { mediaLibraryRoutes } from './media-index/routes'
import { createCheckpointService, type CheckpointService } from './checkpoints/service'
import { checkpointRoutes } from './checkpoints/routes'

export interface Server {
  app: Hono<AuthEnv>
  db: DB
  rooms: Rooms
  assets: AssetStore
  plugins: PluginHost
  secrets: Secrets
  runs: NodeRuns
  plans: EditPlans
  agents: AgentSessions
  library: LibraryStore
  mediaIndex: MediaIndex
  checkpoints: CheckpointService
  canvasApi: (ownerId: string, request: Request) => Promise<Response>
  files: FileServices | undefined
  maintenance: MaintenanceService | null
  directories: ProjectDirectories | null
  close(): Promise<void>
}

/** 文件名带内容哈希的前端产物（apps/web/dist/assets） */
const IMMUTABLE = 'public, max-age=31536000, immutable'

export async function createServer(config: Config): Promise<Server> {
  if (config.desktopDataId) {
    const id = await readFile(join(config.dataDir, DATA_DIRECTORY_MARKER), 'utf8').catch(() => null)
    if (id !== config.desktopDataId)
      throw new Error(`请连接已配置的 Plein 数据磁盘：${config.dataDir}`)
  }
  // 先核验桌面数据盘，再独占目录。启动失败也按相反顺序释放已创建的资源。
  const lifetime = new AsyncDisposableStack()
  lifetime.defer(lockDataDirectory(config.dataDir))
  try {
    return await initializeServer(config, lifetime)
  } catch (error) {
    await lifetime.disposeAsync()
    throw error
  }
}

async function initializeServer(config: Config, lifetime: AsyncDisposableStack): Promise<Server> {
  setMediaTools({ ffmpeg: config.ffmpegPath, ffprobe: config.ffprobePath })
  setSubtitleFont(config.subtitleFont)
  // 上次登记的应用内恢复要在打开数据库之前完成替换
  await applyPendingRestore(config.dataDir)
  const syncEpoch = await readSyncEpoch(config.dataDir)
  const db = openDb(config.dataDir, !!config.desktopDataId)
  lifetime.defer(() => {
    db.$client.close()
  })
  const secrets = loadSecrets(config.dataDir)
  let mediaIndex: MediaIndex | undefined
  const rooms = new Rooms(sqliteDocStore(db, (id) => mediaIndex?.refreshPersistedCanvas(id)))
  lifetime.defer(() => rooms.closeAll())
  const assets = new AssetStore(config.dataDir, db, config.maxUpload)
  await assets.init()
  const voices = new VoiceStore(db)
  const plugins = new PluginHost(
    new PluginRegistry(),
    new ProviderConfigStore(config.dataDir, new Set(config.mockProvider ? ['plein/mock'] : [])),
    assets,
    {
      dataDir: config.dataDir,
      presetEdits: (ownerId) => listPresetEdits(db, ownerId),
      voiceCredential: (ownerId, provider, voiceId) => {
        const voice = voices.find(ownerId, provider, voiceId)
        if (!voice?.credentialId) return undefined
        return {
          credentialId: voice.credentialId,
          credentialFingerprint: voice.credentialFingerprint ?? undefined,
          credentialLabel: voice.credentialLabel ?? undefined,
          voiceName: voice.name,
        }
      },
    },
  )
  plugins.load(builtinPlugins({ mock: config.mockProvider }), true)
  // 本机第三方插件：数据目录 plugins/ 下，每个一个子进程，默认不启用
  const local = new ExternalPlugins(
    plugins,
    join(config.dataDir, 'plugins'),
    join(config.dataDir, 'plugins-state.json'),
  )
  lifetime.defer(() => local.close())
  await local.init()
  const localOnly = config.auth === 'none' && LOOPBACK.has(config.host)
  const pluginInstaller = localOnly
    ? new PluginInstaller(config.dataDir, local, (id) => !!plugins.registry.plugin(id))
    : null
  // 依赖顺序和构造顺序不同。先停止外部入口和维护，接着停止任务，
  // 最后同步项目目录、卸载索引和房间，再关闭数据库和目录锁。
  const projections = lifetime.use(new AsyncDisposableStack())
  const jobs = lifetime.use(new AsyncDisposableStack())
  const services = lifetime.use(new AsyncDisposableStack())
  services.defer(() => pluginInstaller?.close())
  const auth = await createAuth(config.auth, db, secrets, {
    syncEpoch,
    publicUrl: config.publicUrl,
    externalCanvas: localOnly,
    projectDirectories: localOnly,
    onOwnerCreated: () => resumeWorkspace(),
  })
  const runs = new NodeRuns(db, rooms, plugins, { concurrency: config.maxJobs })
  jobs.defer(() => runs.close())
  await holdRestoredJobs(config.dataDir, db, rooms, runs.store)
  const library = new LibraryStore(db, assets)
  mediaIndex = createMediaIndex({ db, rooms })
  projections.defer(() => mediaIndex?.close())
  mediaIndex.install()
  const checkpoints = createCheckpointService({ db, rooms, assets, index: mediaIndex })
  const maintenance =
    config.auth === 'none'
      ? await createMaintenanceService({ db, rooms, assets, dataDir: config.dataDir })
      : null
  services.defer(() => maintenance?.close())
  const motionPreviews = new MotionPreviews(assets)
  services.defer(() => motionPreviews.close())
  const index = mediaIndex
  const offJobs = runs.store.onChange((id) => index.refreshJobSafely(id))
  const offLibrary = library.onChange((id) => index.refreshLibrarySafely(id))
  projections.defer(() => {
    offJobs()
  })
  projections.defer(() => {
    offLibrary()
  })
  // 修改方案：内置智能体、本机 CLI 和对外 MCP 共用一份
  const plans = new EditPlans(db, runs, plugins)
  // 同一份创作路由同时服务界面与 Agent；识别缓存、版本检查与所有权规则不另建副本。
  const creative = new Hono<AuthEnv>()
  creative.route('/', subtitleRoutes({ db, host: plugins, assets, dataDir: config.dataDir }))
  creative.route('/', libraryRoutes(db, library))
  creative.route('/', librarySyncRoutes({ db, library, rooms, assets }))
  creative.route('/', voiceRoutes({ voices, host: plugins, assets }))
  creative.route('/', templateRoutes(db))
  creative.route('/', mediaRoutes(assets))
  creative.route('/', assetRoutes(assets))
  // 只在进程内调用，不挂载到 HTTP；ownerId 来自已认证的会话，不来自工具参数。
  const internal = new Hono<AuthEnv & { Bindings: { ownerId: string } }>()
  internal.use('*', async (c, next) => {
    c.set('principal', { id: c.env.ownerId, role: 'owner' })
    await next()
  })
  internal.route('/', creative)
  // 项目、画布、影响面板与平台设置：与界面共用同一份路由实例，只经已登记的工具路径访问
  const preview = previewer(db)
  const projectApi = projectRoutes(db, rooms, preview, mediaIndex)
  const canvasRoutesApp = canvasRoutes(db, rooms, preview, mediaIndex)
  const runApi = runRoutes(db, runs)
  const pluginApi = pluginRoutes(plugins, { jobs: runs.store, voices, dataDir: config.dataDir })
  const projectDeps = {
    db,
    rooms,
    assets,
    host: plugins,
    dataDir: config.dataDir,
    mediaIndex,
  }
  const packageApi = packageRoutes(projectDeps)
  const directories = localOnly ? new ProjectDirectories(projectDeps) : null
  projections.defer(() => directories?.close())
  internal.route('/', projectApi)
  internal.route('/', packageApi)
  internal.route('/', canvasRoutesApp)
  internal.route('/', runApi)
  internal.route('/', pluginApi)
  const online = localOnly ? onlineCanvas({ db, rooms, assets, config }) : null
  services.defer(() => online?.close())
  if (online) {
    registerExternalCanvasTools(plugins)
    internal.route('/', online.internal)
  }
  const canvasApi = async (ownerId: string, request: Request) =>
    internal.fetch(request, { ownerId })
  // 外部 AI 的文件进出：票据 + 本机路径范围（本机路径只在免登录模式开放）
  const files: FileServices | undefined =
    config.agent || config.mcp
      ? {
          tickets: new FileTickets({
            publicUrl: config.publicUrl,
            fallbackOrigin: () => `http://${config.host}:${config.port}`,
          }),
          local:
            config.auth === 'none'
              ? await localAccess(config.dataDir, config.importRoots)
              : undefined,
          maxUpload: config.maxUpload,
        }
      : undefined
  const agents = new AgentSessions({
    db,
    library,
    rooms,
    runs,
    host: plugins,
    assets,
    plans,
    canvasApi,
    files,
    mediaIndex: index,
    checkpoints,
    dataDir: config.dataDir,
    enabled: config.agent,
  })

  jobs.defer(() => agents.close())
  // 对外开放 MCP 和本机智能体一样，只在本机免登录模式开放
  const external =
    config.auth === 'none' && config.mcp
      ? new ExternalMcp(config.dataDir, {
          db,
          rooms,
          runs,
          host: plugins,
          assets,
          library,
          plans,
          mediaIndex: index,
          checkpoints,
          canvasApi,
          files,
        })
      : null

  services.defer(() => external?.close())
  if (auth.existingOwner) external?.adoptLocalOwner(auth.existingOwner)

  const app = new Hono<AuthEnv>()
  app.use('*', compressRemote())
  app.onError((err, c) => {
    console.error('[http]', err)
    return c.json({ error: 'internal', message: '服务端错误' }, 500)
  })
  // 智能体的 MCP 请求来自本机 CLI，没有桌面端窗口的 Cookie，用会话令牌单独鉴权
  if (config.desktopToken) {
    const guard = desktopGuard(config.desktopToken)
    app.use('*', (c, next) =>
      c.req.path === '/mcp' || c.req.path.startsWith('/mcp/') ? next() : guard(c, next),
    )
  }
  app.use(
    '*',
    originGuard({ authRequired: auth.provider.required, allowedHosts: config.allowedHosts }),
  )
  app.get('/api/health', (c) => c.json({ ok: true }))
  // 放在登录鉴权之前：CLI 用会话令牌访问
  app.route('/', agentMcpRoute(agents, external, files?.tickets))
  if (files) app.route('/', fileRoutes({ tickets: files.tickets, assets, canvasApi }))
  app.route('/', auth.routes)
  app.use('/api/*', auth.requireAuth)
  app.use('/api/*', requireSyncEpoch(syncEpoch))
  app.use('/sync/*', auth.requireAuth)
  app.route('/', projectApi)
  app.route('/', packageApi)
  app.route('/', canvasRoutesApp)
  if (online) app.route('/', online.routes)
  if (directories)
    app.route(
      '/',
      directoryRoutes(
        directories,
        await localAccess(config.dataDir, config.importRoots),
        config.desktopToken,
      ),
    )
  if (maintenance) app.route('/', maintenanceRoutes(maintenance))
  // 素材来源路由要排在 creative 之前：资产文件路由 /api/assets/:id/:variant?
  // 会把 /api/assets/:id/sources 当成变体名抢先匹配，来源分页就永远 404。
  // 顺序由 media-index/route-order.test.ts 守护。
  app.route('/', mediaLibraryRoutes(mediaIndex))
  app.route('/', creative)
  app.route('/', checkpointRoutes(checkpoints))
  // 资产与素材路由已经并进 creative，动态合成路由沿用它们之后的顺序
  app.route('/', motionRoutes({ assets, previews: motionPreviews, db, rooms }))
  app.route('/', syncRoutes(db, rooms, syncEpoch))
  app.route('/', pluginApi)
  app.route('/', localPluginRoutes(local))
  app.route('/', pluginInstallRoutes(pluginInstaller))
  app.route('/', promptRoutes(plugins))
  app.route('/', presetRoutes(db, plugins))
  app.route('/', presetImageRoutes(db, assets))
  app.route('/', runApi)
  app.route(
    '/',
    agentRoutes(db, agents, (canvasId, credential) => runs.assertSynced(canvasId, credential)),
  )
  const capabilities = capabilityRoutes({ db, rooms, runs, host: plugins, assets, library })
  services.defer(capabilities.close)
  app.route('/', capabilities.routes)
  app.route('/', mcpRoutes(external))
  app.all('/api/*', (c) => c.json({ error: 'not_found', message: '接口不存在' }, 404))

  if (config.webDist) {
    const dist = config.webDist
    // 带哈希的构建产物长期缓存；index.html 等每次回服务端确认：升级后不会拿旧页面去找已经不存在的脚本，
    // 服务没起来时也明确打不开，而不是从浏览器的启发式缓存里拿一个半残的旧页面
    app.use(
      '*',
      serveStatic({
        root: dist,
        onFound: (path, c) => {
          c.header('Cache-Control', /\/assets\//.test(path) ? IMMUTABLE : 'no-cache')
        },
      }),
    )
    // 前端路由回退到 index.html
    const index = await readFile(join(dist, 'index.html'), 'utf8')
    app.get('*', (c) => {
      c.header('Cache-Control', 'no-cache')
      return c.html(index)
    })
  }

  const resumeWorkspace = () => {
    // 索引与未结束任务都按持久化所有者恢复。
    void index.rebuild().catch((error) => console.error('[media-index] rebuild failed', error))
    runs.recover()
  }
  // 首次设密码时等所有权迁移完成，免得恢复中的任务继续把产物写给原来的 local。
  if (!auth.provider.required || auth.existingOwner) resumeWorkspace()

  let closeWork: Promise<void> | null = null
  return {
    app,
    db,
    rooms,
    assets,
    plugins,
    secrets,
    runs,
    plans,
    agents,
    library,
    mediaIndex,
    checkpoints,
    maintenance,
    directories,
    canvasApi,
    files,
    close() {
      closeWork ??= lifetime.disposeAsync()
      return closeWork
    },
  }
}
