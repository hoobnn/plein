import type { PanoramaCaptureRequest } from '@plein/nodes'
import { canvasSyncCredential } from '../canvas/syncBarrier'
import {
  API,
  type AgentAccess,
  type AgentApprovalMode,
  type AgentKind,
  type AgentModelCatalog,
  type AgentSession,
  type AgentSettings,
  type AgentSkill,
  type AgentSkillCatalog,
  type AgentSkillDetail,
  type AgentSessionSummary,
  type AgentStatus,
  type Asset,
  type AssetVariant,
  type ArchiveCharacterImage,
  type Canvas,
  type Catalog,
  type CreateLibraryItem,
  type DefaultModelUpdate,
  type DuplicateCanvas,
  type JobList,
  type LatestNodeJobs,
  type JobInfo,
  type BatchItem,
  type RecoverJobOptions,
  type LibraryItem,
  type LibraryKind,
  type CreateVoice,
  type UpdateVoice,
  type Voice,
  type LibraryUpdates,
  type LibrarySyncResult,
  type ApplyLibraryUpdates,
  type SaveLibraryCard,
  type SaveLibraryCardResult,
  type BatchRunOptions,
  type StoryboardBatchRequest,
  type StoryboardBatchPlan,
  type FlowRunOptions,
  type GroupRunOptions,
  type GroupRunStarted,
  type GroupRunState,
  type MediaCapsInfo,
  type MediaCollage,
  type MediaCollageRequest,
  type MediaDerivation,
  type MediaDeriveRequest,
  type SequenceExportRequest,
  type SubtitleRecognizeRequest,
  type SubtitleRecognizeResult,
  type SubtitleRecognitionInfo,
  type SubtitleRecoverRequest,
  type SubtitleRecoverResult,
  type NodeRunOptions,
  type NodeCancelOptions,
  type NodeRunStarted,
  type PreparedInput,
  type PresetChange,
  type PresetChangeResult,
  type Project,
  type ProjectImportPreview,
  type ProjectImportResult,
  type ProjectPackageSummary,
  type ProviderConfigUpdate,
  type ProviderConfigView,
  type ProviderTestResult,
  type RemoteModelsStatus,
  type RewritePrompt,
  type RewritePromptResult,
  type SessionInfo,
  type StaleNodes,
  type ImpactDecision,
  type ImpactReport,
  type ImpactRunOptions,
  type KeepResults,
  type UpdateLibraryItem,
  type UserTemplate,
  type CapabilityCall,
  type CapabilityCallResult,
  type PluginCapabilityInfo,
  type ExternalMcpStatus,
  type ExternalPlatform,
  type ExternalSpace,
  type ExternalTarget,
  type ExternalApply,
  type ExternalPullNew,
  type ExternalPreview,
  type LocalCliInfo,
  type LocalPluginInfo,
  type LocalCliUpdateResult,
  type ExternalMcpToken,
  type IssueExternalMcpToken,
  type ApplyEditPlan,
  type EditPlan,
  type ReviseEditPlan,
} from '@plein/protocol'
import { validateProjectZip } from './projectZip'
import { ApiError, json, reportUnauthorized, request, send, setUnauthorizedHandler } from './http'

export { ApiError, reportUnauthorized, request, send, setUnauthorizedHandler }

/**
 * 带本机文档同步凭据的 POST：服务端必须已包含浏览器这一版文档（含删除）才执行。
 * 只表示「服务端收到了」，能不能安全离开要看持久化确认（见 canvasSync）。
 */
async function synced<T>(
  canvasId: string,
  path: string,
  body: object = {},
  signal?: AbortSignal,
): Promise<T> {
  const expectSnapshot = canvasSyncCredential(canvasId)
  const init = json('POST', expectSnapshot ? { ...body, expectSnapshot } : body)
  return request<T>(path, signal ? { ...init, signal } : init)
}

export const api = {
  externalCanvasTargets: (canvasId: string, signal?: AbortSignal) =>
    request<ExternalTarget[]>(API.externalCanvas(canvasId, 'targets'), { signal }),
  externalCanvasSpaces: (canvasId: string, provider: ExternalPlatform, signal?: AbortSignal) =>
    request<ExternalSpace[]>(API.externalCanvas(canvasId, 'spaces'), {
      ...json('POST', { provider }),
      signal,
    }),
  externalCanvasProjects: (
    canvasId: string,
    body: { provider: ExternalPlatform; space?: string },
    signal?: AbortSignal,
  ) =>
    request<{ id: string; title: string }[]>(API.externalCanvas(canvasId, 'projects'), {
      ...json('POST', body),
      signal,
    }),
  externalCanvasPreview: (canvasId: string, body: ExternalTarget, signal?: AbortSignal) =>
    synced<ExternalPreview>(canvasId, API.externalCanvas(canvasId, 'preview'), body, signal),
  externalCanvasPullNew: (
    canvasId: string,
    body: ExternalPullNew & { expectTarget?: string },
    signal?: AbortSignal,
  ) =>
    synced<{ imported: number }>(canvasId, API.externalCanvas(canvasId, 'pull-new'), body, signal),
  externalCanvasApply: (
    canvasId: string,
    body: ExternalApply & { expectTarget?: string },
    signal?: AbortSignal,
  ) => synced<void>(canvasId, API.externalCanvas(canvasId, 'apply'), body, signal),
  storyboardBatchPreview: (canvasId: string, boardId: string, body: StoryboardBatchRequest) =>
    synced<StoryboardBatchPlan>(canvasId, API.storyboardBatchPreview(canvasId, boardId), body),
  storyboardBatchCommit: (canvasId: string, boardId: string, token: string) =>
    synced<GroupRunStarted>(canvasId, API.storyboardBatchCommit(canvasId, boardId), { token }),
  session: () => request<SessionInfo>(API.session),
  /** 首次创建所有者账号（Better Auth 注册，成功后即登录） */
  setup: (input: { name: string; email: string; password: string }) =>
    request(`${API.auth}/sign-up/email`, json('POST', input)),
  login: (input: { email: string; password: string }) =>
    request(`${API.auth}/sign-in/email`, json('POST', input)),
  logout: () => request(`${API.auth}/sign-out`, json('POST', {})),

  projects: () => request<Project[]>(API.projects),
  project: (id: string) => request<Project>(API.project(id)),
  /** 新建项目，服务端同时建好第一张画布（lastCanvasId） */
  createProject: (title?: string) =>
    request<Project>(API.projects, json('POST', title ? { title } : {})),
  renameProject: (id: string, title: string) =>
    request<Project>(API.project(id), json('PATCH', { title })),
  deleteProject: (id: string) => request<void>(API.project(id), { method: 'DELETE' }),
  projectCanvases: (id: string) => request<Canvas[]>(API.projectCanvases(id)),
  /** 导出前的概要：范围、数量和大小 */
  projectPackageSummary: (id: string, history: boolean) =>
    request<ProjectPackageSummary>(API.projectPackageSummary(id, history)),
  /** 上传项目包做预检，通过时返回预检结果（还没写入） */
  inspectProjectPackage: (file: File) =>
    request<ProjectImportPreview>(API.projectImports, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    }),
  commitProjectImport: (token: string) =>
    request<ProjectImportResult>(API.projectImport(token), { method: 'POST' }),
  discardProjectImport: (token: string) =>
    request<void>(API.projectImport(token), { method: 'DELETE' }),
  canvases: () => request<Canvas[]>(API.canvases),
  createCanvas: (projectId: string, title?: string) =>
    request<Canvas>(API.canvases, json('POST', { projectId, ...(title ? { title } : {}) })),
  ensureFirstCanvas: (projectId: string) =>
    request<Canvas>(API.canvases, json('POST', { projectId, title: '画布 1', whenEmpty: true })),
  canvas: (id: string) => request<Canvas>(API.canvas(id)),
  renameCanvas: (id: string, title: string) =>
    request<Canvas>(API.canvas(id), json('PATCH', { title })),
  duplicateCanvas: (id: string, body: DuplicateCanvas = {}) =>
    request<Canvas>(API.canvasDuplicate(id), json('POST', body)),
  moveCanvas: (id: string, projectId: string) =>
    request<Canvas>(API.canvas(id), json('PATCH', { projectId })),
  deleteCanvas: (id: string) => request<void>(API.canvas(id), { method: 'DELETE' }),
  templates: () => request<UserTemplate[]>(API.templates),
  /** data 是 ClipboardData（Frame 及其内容），服务端按 TemplateData 校验 */
  saveTemplate: (title: string, data: object) =>
    request<UserTemplate>(API.templates, json('POST', { title, data })),
  deleteTemplate: (id: string) => request<void>(API.template(id), { method: 'DELETE' }),

  library: (kind?: LibraryKind) =>
    request<LibraryItem[]>(kind ? `${API.library}?kind=${kind}` : API.library),
  createLibraryItem: (body: CreateLibraryItem) =>
    request<LibraryItem>(API.library, json('POST', body)),
  saveLibraryCard: (body: SaveLibraryCard) =>
    request<SaveLibraryCardResult>('/api/library/save-card', json('POST', body)),
  libraryItem: (id: string) => request<LibraryItem>(API.libraryItem(id)),
  updateLibraryItem: (id: string, body: UpdateLibraryItem) =>
    request<LibraryItem>(API.libraryItem(id), json('PATCH', body)),
  archiveCharacterImage: (id: string, body: ArchiveCharacterImage) =>
    request<LibraryItem>(`${API.libraryItem(id)}/character-image`, json('POST', body)),
  capturePanoramaView: (id: string, body: PanoramaCaptureRequest, signal?: AbortSignal) =>
    request<LibraryItem>(`${API.libraryItem(id)}/panorama-view`, { ...json('POST', body), signal }),
  deleteLibraryItem: (id: string) => request<void>(API.libraryItem(id), { method: 'DELETE' }),
  markLibraryUsed: (id: string) => request<void>(API.libraryUse(id), json('POST', {})),

  voices: () => request<Voice[]>(API.voices),
  createVoice: (body: CreateVoice) => request<Voice>(API.voices, json('POST', body)),
  updateVoice: (id: string, body: UpdateVoice) =>
    request<Voice>(API.voice(id), json('PATCH', body)),
  refreshVoice: (id: string) => request<Voice>(API.voiceRefresh(id), json('POST', {})),
  deleteVoice: (id: string) => request<void>(API.voice(id), { method: 'DELETE' }),
  libraryUpdates: (id: string) =>
    request<LibraryUpdates>(`/api/library/${encodeURIComponent(id)}/updates`),
  applyLibraryUpdates: (id: string, body: ApplyLibraryUpdates) =>
    request<LibrarySyncResult>(
      `/api/library/${encodeURIComponent(id)}/updates`,
      json('POST', body),
    ),

  catalog: () => request<Catalog>(API.catalog),
  changePreset: (change: PresetChange) =>
    request<PresetChangeResult>(API.presets, json('POST', change)),
  uploadPresetImage: (file: File, signal?: AbortSignal) =>
    request<{ id: string }>(API.presetImages, {
      method: 'POST',
      body: file,
      signal,
      headers: { 'content-type': file.type || 'application/octet-stream' },
    }),
  /** 画布最近的运行记录（任务面板） */
  /** 任务面板还要能处理最近 100 条以外阻止节点再次运行的任务。 */
  canvasJobs: (id: string) => request<JobList>(`${API.canvasJobs(id)}?includePending=1`),
  /** 按精确 ID 读取该画布历史作业，不从最近任务列表推断。 */
  canvasJob: (canvasId: string, jobId: string): Promise<JobInfo> =>
    request<JobInfo>(API.canvasJob(canvasId, jobId)),
  /** 调用方可传整张分镜；每个请求最多 100 个，服务端只返回各节点最新一条。 */
  canvasNodeJobs: async (id: string, nodeIds: readonly string[]): Promise<LatestNodeJobs> => {
    const nodes = [...new Set(nodeIds)]
    const jobs: JobInfo[] = []
    for (let offset = 0; offset < nodes.length; offset += 100) {
      const result = await request<LatestNodeJobs>(
        `${API.canvasJobs(id)}/latest`,
        json('POST', { nodes: nodes.slice(offset, offset + 100) }),
      )
      jobs.push(...result.jobs)
    }
    return { jobs }
  },
  providerConfig: (id: string) => request<ProviderConfigView>(API.providerConfig(id)),
  pollProviderConfig: (id: string, signal?: AbortSignal) =>
    request<ProviderConfigView | { remoteModelsPending: true }>(
      `${API.providerConfig(id)}?poll=remote-models`,
      { signal },
    ),
  updateProviderConfig: (id: string, body: ProviderConfigUpdate) =>
    request<ProviderConfigView>(API.providerConfig(id), json('PUT', body)),
  setDefaultModel: (body: DefaultModelUpdate) =>
    request<{ defaultModels: Catalog['defaultModels'] }>(API.modelDefaults, json('PUT', body)),
  localPlugins: () => request<LocalPluginInfo[]>(API.localPlugins),
  setLocalPlugin: (id: string, enabled: boolean) =>
    request<LocalPluginInfo>(API.localPlugin(id), json('PUT', { enabled })),
  reloadLocalPlugin: (id: string) =>
    request<LocalPluginInfo>(`${API.localPlugin(id)}/reload`, json('POST', {})),
  rescanLocalPlugins: () =>
    request<LocalPluginInfo[]>(`${API.localPlugins}/rescan`, json('POST', {})),
  /** 检查平台；credential 指定用哪一组密钥（缺省用当前组） */
  testProvider: (id: string, credential?: string) =>
    request<ProviderTestResult>(
      API.providerTest(id),
      json('POST', credential ? { credential } : {}),
    ),
  /** 手动刷新平台的远端模型列表；失败原因随返回的 RemoteModelsStatus 给出 */
  refreshRemoteModels: (id: string) =>
    request<RemoteModelsStatus>(API.providerRemoteModelsRefresh(id), json('POST', {})),
  rewritePrompt: (body: RewritePrompt, signal?: AbortSignal) =>
    request<RewritePromptResult>(API.promptRewrite, { ...json('POST', body), signal }),

  agentStatus: (refresh = false) =>
    request<AgentStatus>(refresh ? `${API.agent}?refresh=1` : API.agent),
  agentSessions: (canvasId: string) => request<AgentSessionSummary[]>(API.agentSessions(canvasId)),
  agentModels: (agent: AgentKind, refresh = false) =>
    request<AgentModelCatalog>(`${API.agentModels(agent)}${refresh ? '?refresh=1' : ''}`),
  agentSkills: (agent: AgentKind, refresh = false) =>
    request<AgentSkillCatalog>(`${API.agentSkills(agent)}${refresh ? '?refresh=1' : ''}`),
  agentSkill: (agent: AgentKind, id: string) =>
    request<AgentSkillDetail>(API.agentSkill(agent, id)),
  toggleAgentSkill: (agent: AgentKind, id: string, enabled: boolean) =>
    request<AgentSkill>(API.agentSkill(agent, id), json('PATCH', { enabled })),
  createAgentSession: (canvasId: string, agent: AgentKind, settings?: AgentSettings) =>
    request<AgentSession>(API.agentSessions(canvasId), json('POST', { agent, settings })),
  agentSession: (id: string) => request<AgentSession>(API.agentSession(id)),
  updateAgentSession: (id: string, settings: AgentSettings) =>
    request<AgentSession>(API.agentSession(id), json('PATCH', settings)),
  resetAgentContext: (id: string) =>
    request<AgentSession>(API.agentContextReset(id), json('POST', {})),
  deleteAgentSession: (id: string) => request<void>(API.agentSession(id), { method: 'DELETE' }),
  sendAgentMessage: (
    id: string,
    text: string,
    selection?: string[],
    opts: {
      approval?: AgentApprovalMode
      plan?: boolean
      access?: AgentAccess
      skill?: string
      expectSnapshot?: string
    } = {},
  ) => request<void>(API.agentMessages(id), json('POST', { text, selection, ...opts })),
  decideAgentApproval: (
    id: string,
    approvalId: string,
    allow: boolean,
    pick?: ApplyEditPlan,
    expectSnapshot?: string,
  ) =>
    request<void>(
      API.agentApproval(id, approvalId),
      json('POST', { allow, ...pick, ...(expectSnapshot ? { expectSnapshot } : {}) }),
    ),
  reviseAgentEditPlan: (id: string, approvalId: string, edits: ReviseEditPlan['edits']) =>
    request<EditPlan>(API.agentEditPlan(id, approvalId), json('POST', { edits })),
  stopAgent: (id: string) => request<void>(API.agentStop(id), json('POST', {})),
  undoAgentTurn: (id: string, turn: string) =>
    request<void>(API.agentUndo(id, turn), json('POST', {})),
  capabilities: () => request<PluginCapabilityInfo[]>(API.capabilities),
  localClis: (refresh = false) =>
    request<LocalCliInfo[]>(refresh ? `${API.agentClis}?refresh=1` : API.agentClis),
  updateLocalCli: (id: string) =>
    request<LocalCliUpdateResult>(API.agentCliUpdate(id), json('POST', {})),
  externalMcp: () => request<ExternalMcpStatus>(API.mcpExternal),
  issueExternalMcp: (body: IssueExternalMcpToken = {}) =>
    request<ExternalMcpToken>(API.mcpExternal, json('POST', body)),
  revokeExternalMcp: () => request<void>(API.mcpExternal, { method: 'DELETE' }),
  revokeExternalMcpToken: (id: string) =>
    request<void>(`${API.mcpExternal}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  callCapability: (canvasId: string, name: string, body: Partial<CapabilityCall>) =>
    request<CapabilityCallResult>(API.capabilityCall(canvasId, name), json('POST', body)),
  undoCapabilityCall: (id: string) => request<void>(API.capabilityUndo(id), json('POST', {})),

  /** expect 为用户看过的实际输入哈希：输入在那之后变了，服务端返回 409 input_changed */
  runNode: (canvasId: string, nodeId: string, opts: NodeRunOptions = {}) =>
    synced<NodeRunStarted>(canvasId, API.nodeRun(canvasId, nodeId), opts),
  /** 节点的实际输入预览（不调用付费生成）；带上本机文档同步凭据，服务端未收到本机改动时 409 sync_pending */
  nodeInput: (canvasId: string, nodeId: string, signal?: AbortSignal) =>
    synced<PreparedInput>(canvasId, API.nodeInput(canvasId, nodeId), {}, signal),
  cancelNode: (canvasId: string, nodeId: string, opts: NodeCancelOptions = {}) =>
    request<void>(API.nodeCancel(canvasId, nodeId), json('POST', opts)),
  /** 整组运行 Frame 里的节点 */
  runFrame: (canvasId: string, frameId: string, body: GroupRunOptions) =>
    synced<GroupRunStarted>(canvasId, API.frameRun(canvasId, frameId), body),
  /** 运行到此处 / 运行下游 */
  runFlow: (canvasId: string, nodeId: string, body: FlowRunOptions) =>
    synced<GroupRunStarted>(canvasId, API.nodeFlowRun(canvasId, nodeId), body),
  /** 批量运行一组节点，它们 @ 到的卡片的上游先跑 */
  runBatch: (canvasId: string, nodeId: string, body: BatchRunOptions) =>
    synced<GroupRunStarted>(canvasId, API.nodeBatchRun(canvasId, nodeId), body),
  /**
   * 服务端是否已经收到并保存了这版文档。
   * 只是「收到」不算保存：服务端要真正写进数据库才回 persisted。
   */
  canvasSync: (canvasId: string, expectSnapshot: string) =>
    request<{ included: boolean; persisted: boolean }>(
      API.canvasSync(canvasId),
      json('POST', { expectSnapshot }),
    )
      .then((result) => result.persisted === true)
      .catch(() => false),
  groupRun: (groupId: string, signal?: AbortSignal) =>
    request<GroupRunState>(API.groupRun(groupId), { signal }),
  cancelGroup: (groupId: string) => request<void>(API.groupCancel(groupId), { method: 'POST' }),
  groupItems: (groupId: string) => request<BatchItem[]>(API.groupItems(groupId)),
  /** 任务恢复：重新获取、填任务 ID 续查、核查后重新提交、标记已处理 */
  recoverJob: (canvasId: string, jobId: string, body: RecoverJobOptions) =>
    request<JobInfo>(API.jobRecover(canvasId, jobId), json('POST', body)),
  canvasStale: (canvasId: string, signal?: AbortSignal) =>
    synced<StaleNodes>(canvasId, API.canvasStale(canvasId), {}, signal),
  /** 修改的影响（只读，不调用付费平台） */
  canvasImpact: (canvasId: string) => request<ImpactReport>(API.canvasImpact(canvasId)),
  /** 保留过期结果；输入在查看后又变了时服务端返回 409 input_changed */
  keepResults: (canvasId: string, body: KeepResults) =>
    request<ImpactDecision[]>(API.impactKeep(canvasId), json('POST', body)),
  revokeKeep: (canvasId: string, id: string) =>
    request<void>(API.impactDecision(canvasId, id), { method: 'DELETE' }),
  /** 只运行勾选的受影响节点 */
  runImpact: (canvasId: string, body: ImpactRunOptions) =>
    synced<GroupRunStarted>(canvasId, API.impactRun(canvasId), body),

  mediaDerive: (body: MediaDeriveRequest, signal?: AbortSignal) =>
    request<MediaDerivation>(API.mediaDerive, { ...json('POST', body), signal }),
  mediaCollage: (body: MediaCollageRequest) =>
    request<MediaCollage>(API.mediaCollage, json('POST', body)),
  /** 剪辑工程（OTIO / FCPXML + 素材）：返回一个短期下载地址 */
  sequenceExport: (body: SequenceExportRequest, signal?: AbortSignal) =>
    request<{ url: string }>(API.sequenceExport, { ...json('POST', body), signal }),
  sequenceExportFile: async (url: string, signal?: AbortSignal) => {
    try {
      const response = await send(url, { signal })
      if (
        response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
        'application/zip'
      ) {
        await response.body?.cancel()
        throw new Error('没有收到有效的 ZIP 工程文件，请重新导出')
      }
      const blob = await response.blob()
      await validateProjectZip(blob)
      signal?.throwIfAborted()
      return blob
    } catch (error) {
      if (!signal?.aborted && error instanceof TypeError)
        throw new Error('工程文件读取中断，请检查连接后重新导出', { cause: error })
      throw error
    }
  },
  subtitleRecognize: (body: SubtitleRecognizeRequest) =>
    request<SubtitleRecognizeResult>(API.subtitleRecognize, json('POST', body)),
  subtitleRecognition: (model: string, assetId: string) =>
    request<SubtitleRecognitionInfo | null>(
      `${API.subtitleRecognition}?${new URLSearchParams({ model, assetId })}`,
    ),
  subtitleRecover: (body: SubtitleRecoverRequest) =>
    request<SubtitleRecoverResult>(API.subtitleRecover, json('POST', body)),
  mediaCaps: (signal?: AbortSignal) => request<MediaCapsInfo>(API.mediaCaps, { signal }),

  assetMeta: (id: string, signal?: AbortSignal) => request<Asset>(API.assetMeta(id), { signal }),
  /** 资产原文件 */
  assetBlob: async (id: string, signal?: AbortSignal) =>
    (await send(API.asset(id), { signal })).blob(),
  upload: (file: File, signal?: AbortSignal) =>
    request<Asset>(API.assets, {
      method: 'POST',
      signal,
      headers: {
        'content-type': file.type || 'application/octet-stream',
        'x-file-name': encodeURIComponent(file.name),
      },
      body: file,
    }),
}

export const assetUrls = {
  original: (id: string) => API.asset(id),
  variant: (id: string, v: AssetVariant) => API.assetVariant(id, v),
}

/** 同步地址：与页面同源（开发时经 Vite 代理） */
export function syncUrl(epoch = '') {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  // y-websocket 用 serverUrl + room 作为跨标签页广播频道，不能只把代号放进查询参数。
  const base = `${proto}//${location.host}${API.sync}`
  return epoch ? `${base}/${encodeURIComponent(epoch)}` : base
}
