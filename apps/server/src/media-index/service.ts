import { sha256 } from '../hash'
import { RESULTS_KEY } from '@plein/doc'
import type {
  MediaLibraryPage,
  MediaLibraryQuery,
  MediaSource,
  MediaSourcesPage,
} from '@plein/protocol'
import type * as Y from 'yjs'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { checkpointMissingAssets } from '../checkpoints/archive'
import { ASSET_HASH, documentReferences, readCanvas, stringReferences } from './references'
import { MediaIndexStore, type SourceReference, type SourceRow } from './store'

const INDEX_VERSION = 7
/** 最多缓存这么多张画布的元素清单 */
const ELEMENT_IDS_LIMIT = 200
type SqlRow = Record<string, unknown>
type SourceKind = MediaSource['type']

export class MediaIndexError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'media_index_building',
    message: string,
  ) {
    super(message)
  }
}

const digest = (value: unknown) => sha256(JSON.stringify(value))
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const json = (value: string | null | undefined): unknown => {
  try {
    return JSON.parse(value ?? 'null')
  } catch {
    return null
  }
}

/** 平台返回的文件名（image、doubao.mp3）看不出内容，换成来源里的名称；自己导入的保留原名 */
const GENERIC_NAME =
  /^(?:image|video|audio|music|speech|output|result|untitled|doubao|bailian|volc|ark|openai|minimax|kling|jimeng|plein)[\w-]*(?:\.\w+)?$/i

function displayTitle(name: string, sources: readonly MediaSource[]) {
  if (!GENERIC_NAME.test(name)) return name
  const source =
    sources.find((item) => item.type === 'canvas' && item.adopted) ??
    sources.find((item) => item.type === 'canvas') ??
    sources.find((item) => item.type === 'library')
  if (!source) return name
  const at = source.type === 'canvas' ? source.label.indexOf(' / ') : -1
  return at < 0 ? source.label : source.label.slice(at + 3)
}

export function createMediaIndex(deps: { db: DB; rooms: Rooms }) {
  return new MediaIndex(deps.db, deps.rooms)
}

/** 资产清单是事实来源；来源投影可从文档、任务、资产库和检查点完整重建。 */
export class MediaIndex {
  private dirty = new Set<string>()
  private elementIdCache = new Map<string, { updatedAt: number; ids: Set<string> }>()
  private detach = new Map<string, () => void>()
  private disposers: Array<() => void> = []
  private rebuilding: Promise<void> | null = null
  private repairTimer: NodeJS.Timeout | null = null
  private repairDelay = 1000
  private repairRevision = 0
  private incomplete = false
  private installed = false
  private closed = false
  constructor(
    readonly db: DB,
    readonly rooms: Rooms,
  ) {}

  private store() {
    return new MediaIndexStore(this.db)
  }

  install() {
    if (this.installed || this.closed) return
    this.installed = true
    const watch = (id: string) => {
      if (this.detach.has(id)) return
      const room = this.rooms.get(id)
      const changed = (transaction: Y.Transaction) => {
        const elements = room.doc.getMap('elements')
        for (const [type, keys] of transaction.changed) {
          if (
            (type as unknown) === elements ||
            [...keys].some(
              (key) =>
                key === 'assetId' ||
                key === 'results' ||
                key === RESULTS_KEY ||
                key === 'adopted' ||
                key === 'name',
            ) ||
            type._item?.parentSub === 'params' ||
            // 结果数组是子类型：逐条插删只改子数组，元素自身的键没动。
            type._item?.parentSub === RESULTS_KEY
          ) {
            this.dirty.add(id)
            return
          }
        }
      }
      room.doc.on('afterTransaction', changed)
      const destroyed = () => {
        this.detach.delete(id)
        if (!this.closed && this.dirty.delete(id)) this.refreshCanvas(id)
      }
      const remove = () => {
        room.doc.off('afterTransaction', changed)
        room.doc.off('destroy', destroyed)
      }
      this.detach.set(id, remove)
      room.doc.on('destroy', destroyed)
      this.dirty.add(id)
    }
    this.disposers.push(
      this.rooms.onLoad(watch),
      this.rooms.onDrop((id) => {
        this.detach.get(id)?.()
        this.detach.delete(id)
        this.dirty.delete(id)
        this.elementIdCache.delete(id)
        this.projectSafely(() => this.store().dropCanvasSources(id))
      }),
    )
    for (const id of this.rooms.loaded()) watch(id)
  }

  close() {
    this.closed = true
    if (this.repairTimer) clearTimeout(this.repairTimer)
    this.repairTimer = null
    for (const fn of this.disposers) fn()
    for (const fn of this.detach.values()) fn()
    this.detach.clear()
    this.dirty.clear()
    this.installed = false
  }
  flush() {
    for (const id of [...this.dirty]) {
      this.refreshCanvas(id)
      this.dirty.delete(id)
    }
  }
  /** 放在 doc_updates 持久化事务内；纯布局更新不重建媒体投影。 */
  refreshPersistedCanvas(id: string) {
    if (this.closed) return
    if (!this.rooms.has(id) || this.dirty.has(id)) {
      this.refreshCanvas(id)
      this.dirty.delete(id)
    }
  }
  get ready() {
    if (this.closed || this.incomplete) return false
    const meta = this.store().meta()
    return !this.rebuilding && meta?.version === INDEX_VERSION && meta.completed_at != null
  }

  rebuild(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.rebuilding) return this.rebuilding
    this.incomplete = true
    const revision = this.repairRevision
    const build = async () => {
      if (this.closed) return
      this.markIncomplete()
      this.store().clearSources()
      const groups = [
        ['canvases', (id: string) => this.refreshCanvas(id)],
        ['jobs', (id: string) => this.refreshJob(id)],
        ['library_items', (id: string) => this.refreshLibrary(id)],
        ['canvas_checkpoints', (id: string) => this.refreshCheckpoint(id)],
      ] as const
      for (const [table, refresh] of groups) {
        if (this.closed) return
        for (const id of this.store().sourceIds(table)) {
          if (this.closed) return
          refresh(id)
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }
      if (this.closed) return
      this.flush()
      this.purgeDeletedSources()
      // 补建让出事件循环时，非文档投影可能失败；那次来源必须经下一次完整补建确认。
      if (revision !== this.repairRevision) {
        this.scheduleRepair()
        return
      }
      this.store().markComplete(INDEX_VERSION)
      this.incomplete = false
      this.repairDelay = 1000
      if (this.repairTimer) clearTimeout(this.repairTimer)
      this.repairTimer = null
    }
    this.rebuilding = build()
      .catch((error) => {
        this.scheduleRepair()
        throw error
      })
      .finally(() => {
        this.rebuilding = null
      })
    return this.rebuilding
  }

  private markIncomplete() {
    this.store().markIncomplete(INDEX_VERSION)
  }

  private scheduleRepair() {
    if (this.closed || this.repairTimer) return
    const delay = this.repairDelay
    this.repairDelay = Math.min(delay * 2, 30_000)
    this.repairTimer = setTimeout(() => {
      this.repairTimer = null
      if (this.closed) return
      if (this.rebuilding) {
        this.scheduleRepair()
        return
      }
      void this.rebuild().catch((error) => console.error('[media-index] repair failed', error))
    }, delay)
    this.repairTimer.unref?.()
  }

  private projectSafely(project: () => void) {
    if (this.closed) return
    try {
      project()
    } catch (error) {
      this.incomplete = true
      this.repairRevision++
      console.error('[media-index] projection failed; rebuilding', error)
      try {
        this.markIncomplete()
      } catch (markError) {
        // 即使 SQLite 此刻不可写，内存状态仍会拒绝读取一份被误认为完整的索引。
        console.error('[media-index] incomplete marker failed', markError)
      }
      this.scheduleRepair()
    }
  }

  /** canonical 写入已经成功；派生索引故障不能把它变成不确定的失败结果。 */
  refreshJobSafely(id: string) {
    this.projectSafely(() => this.refreshJob(id))
  }
  refreshCanvasSafely(id: string) {
    this.projectSafely(() => this.refreshCanvas(id))
  }
  refreshLibrarySafely(id: string) {
    this.projectSafely(() => this.refreshLibrary(id))
  }
  dropProjectSafely(owner: string, id: string) {
    this.projectSafely(() => this.store().dropProjectSources(owner, id))
  }

  private replace(type: SourceKind, id: string, rows: SourceReference[]) {
    this.store().replaceSources(type, id, rows)
  }

  refreshCanvas(id: string) {
    const row = this.store().canvas(id)
    if (!row) {
      this.replace('canvas', id, [])
      return
    }
    // 已加载的协作房间已经持有最新 Y.Doc。直接在现有文档上读取，避免每次
    // 持久化都做一次完整的 encodeStateAsUpdate/applyUpdate 往返。未加载的
    // 画布仍从 SQLite 更新重放，保持首页或后台修复的行为不变。
    const refs = readCanvas(this.db, this.rooms, id, documentReferences)
    this.replace(
      'canvas',
      id,
      refs.map((ref) => ({
        owner_id: row.owner_id,
        asset_id: ref.assetId,
        source_type: 'canvas',
        source_id: id,
        locator: ref.locator,
        project_id: row.project_id,
        canvas_id: id,
        node_id: ref.nodeId,
        result_id: ref.resultId,
        label: `${row.title} / ${ref.label}`,
        created_at: row.created_at,
        adopted: +ref.adopted,
        explicit: ref.explicit && ASSET_HASH.test(ref.assetId),
      })),
    )
  }

  refreshJob(id: string) {
    const row = this.store().job(id)
    if (!row) {
      this.replace('job', id, [])
      return
    }
    const rows: SourceRow[] = []
    const add = (assetId: string, locator: string) =>
      rows.push({
        owner_id: row.owner_id,
        asset_id: assetId,
        source_type: 'job',
        source_id: id,
        locator,
        project_id: row.project_id,
        canvas_id: row.canvas_id,
        node_id: row.node_id,
        result_id: null,
        label: `${row.title} / 生成记录`,
        created_at: row.created_at,
        adopted: 0,
      })
    const calls = json(row.calls)
    if (calls && typeof calls === 'object')
      for (const [key, call] of Object.entries(calls)) {
        if (call?.state === 'done')
          stringReferences(call.result?.assets, (asset, path) => add(asset, `calls/${key}${path}`))
      }
    const recovery = json(row.recovery) as { assets?: unknown } | null
    stringReferences(recovery?.assets, (asset, path) => add(asset, `recovery${path}`))
    this.replace('job', id, rows)
  }

  refreshLibrary(id: string) {
    const row = this.store().library(id)
    const rows: SourceRow[] = []
    if (row) {
      const data = json(row.data) as {
        images?: unknown
        video?: unknown
        videoCompositionSource?: unknown
        profile?: unknown
        sceneViews?: unknown
        coverAssetId?: unknown
      } | null
      stringReferences(
        {
          images: data?.images,
          video: data?.video,
          videoCompositionSource: data?.videoCompositionSource,
          profile: data?.profile,
          sceneViews: data?.sceneViews,
          coverAssetId: data?.coverAssetId,
        },
        (asset, path) =>
          rows.push({
            owner_id: row.owner_id,
            asset_id: asset,
            source_type: 'library',
            source_id: id,
            locator: path,
            project_id: row.project_id,
            canvas_id: null,
            node_id: null,
            result_id: null,
            label: row.name,
            created_at: row.created_at,
            adopted: 0,
          }),
      )
    }
    this.replace('library', id, rows)
  }

  refreshCheckpoint(id: string) {
    const cp = this.store().checkpoint(id)
    if (!cp) {
      this.replace('checkpoint', id, [])
      return
    }
    const refs = new Set(
      this.store()
        .checkpointAssets(id)
        .map((row) => row.asset_id),
    )
    for (const asset of checkpointMissingAssets(this.db, cp, refs))
      if (ASSET_HASH.test(asset)) refs.add(asset)
    this.replace(
      'checkpoint',
      id,
      [...refs].map((asset) => ({
        owner_id: cp.owner_id,
        asset_id: asset,
        source_type: 'checkpoint',
        source_id: id,
        locator: asset,
        project_id: cp.project_id,
        canvas_id: null,
        node_id: null,
        result_id: null,
        label: cp.name,
        created_at: cp.created_at,
        adopted: 0,
        explicit: true,
      })),
    )
  }

  purgeDeletedSources() {
    this.store().purgeDeletedSources()
  }

  private requireReady() {
    if (!this.ready)
      throw new MediaIndexError('media_index_building', '正在建立素材索引，请稍后重试')
    this.flush()
  }
  private requireProject(owner: string, id?: string) {
    if (id && !this.store().projectExists(owner, id))
      throw new MediaIndexError('not_found', '项目不存在')
  }
  private cursor(value: string | undefined, filter: string): SqlRow | null {
    if (!value) return null
    try {
      const c = JSON.parse(Buffer.from(value, 'base64url').toString())
      if (
        c.filter !== filter ||
        !Number.isSafeInteger(c.asOf) ||
        typeof c.id !== 'string' ||
        !Number.isSafeInteger(c.at)
      )
        throw new Error()
      return c
    } catch {
      throw new MediaIndexError('invalid', '分页游标无效，请重新读取素材')
    }
  }

  setRemoved(owner: string, ids: string[], removed: boolean) {
    return this.store().setRemoved(owner, ids, removed ? Date.now() : null)
  }

  list(owner: string, query: MediaLibraryQuery): MediaLibraryPage {
    this.requireReady()
    this.requireProject(owner, query.projectId)
    const filter = digest([
      owner,
      query.projectId ?? '',
      query.kind ?? '',
      query.q,
      ...(query.adopted ? ['adopted'] : []),
      ...(query.removed ? ['removed'] : []),
    ])
    const cursor = this.cursor(query.cursor, filter)
    const asOf = (cursor?.asOf as number | undefined) ?? Date.now()
    const rows = this.store().listAssets(
      {
        owner,
        asOf,
        kind: query.kind,
        projectId: query.projectId,
        adopted: !!query.adopted,
        removed: !!query.removed,
        q: query.q,
        cursor,
      },
      query.limit + 1,
    )
    const more = rows.length > query.limit
    const shown = rows.slice(0, query.limit)
    const canvasNodes = new Map<string, Set<string>>()
    // 一页素材的来源数与来源行一起查，避免每条素材再查两次。
    const ids = shown.map((r) => r.id as string)
    const counts = new Map<string, number>()
    const rowsByAsset = new Map<string, SourceRow[]>()
    if (ids.length) {
      for (const row of this.store().sourceCounts(owner, ids)) counts.set(row.asset_id, row.n)
      for (const row of this.store().assetSources(owner, ids)) {
        const list = rowsByAsset.get(row.asset_id)
        if (list) list.push(row)
        else rowsByAsset.set(row.asset_id, [row])
      }
    }
    const items = shown.map((r) => {
      const id = r.id as string
      const sourceCount = counts.get(id) ?? 0
      // 每条素材的来源行已经在 SQL 层限到三条
      const sources = (rowsByAsset.get(id) ?? []).map((s) => this.source(s, canvasNodes))
      return {
        id: r.id,
        kind: r.kind,
        mime: r.mime,
        name: r.name,
        title: displayTitle(r.name as string, sources),
        size: r.size,
        width: r.width ?? undefined,
        height: r.height ?? undefined,
        duration: r.duration ?? undefined,
        videoDuration: r.video_duration ?? undefined,
        variants: json(r.variants as string) ?? [],
        createdAt: r.created_at,
        sourceCount,
        sources,
      } as MediaLibraryPage['items'][number]
    })
    const last = shown.at(-1)
    return {
      items,
      nextCursor: more && last ? encode({ filter, asOf, at: last.created_at, id: last.id }) : null,
    }
  }

  /**
   * 未加载画布的元素 id，按最后修改时间复用：素材库翻页时不必反复重放同一批画布。
   * 已加载的画布内容随时在变，直接读内存里的文档，不进缓存。
   */
  private elementIds(canvasId: string, updatedAt: number): Set<string> {
    const read = () =>
      readCanvas(
        this.db,
        this.rooms,
        canvasId,
        (doc) => new Set([...doc.elements()].map((el) => el.id)),
      )
    if (this.rooms.has(canvasId)) return read()
    const cached = this.elementIdCache.get(canvasId)
    if (cached?.updatedAt === updatedAt) return cached.ids
    const ids = read()
    this.elementIdCache.delete(canvasId)
    this.elementIdCache.set(canvasId, { updatedAt, ids })
    if (this.elementIdCache.size > ELEMENT_IDS_LIMIT)
      this.elementIdCache.delete(this.elementIdCache.keys().next().value!)
    return ids
  }

  private source(r: SourceRow, canvasNodes: Map<string, Set<string>>): MediaSource {
    if (r.canvas_id && r.node_id && !canvasNodes.has(r.canvas_id)) {
      const updatedAt = this.store().canvasUpdatedAt(r.canvas_id, r.owner_id)
      if (updatedAt !== undefined)
        canvasNodes.set(r.canvas_id, this.elementIds(r.canvas_id, updatedAt))
    }
    const locatable = !!r.canvas_id && !!r.node_id && !!canvasNodes.get(r.canvas_id)?.has(r.node_id)
    return {
      type: r.source_type,
      id: r.source_id,
      locator: r.locator,
      projectId: r.project_id,
      canvasId: r.canvas_id,
      nodeId: r.node_id,
      resultId: r.result_id,
      label: r.label,
      createdAt: r.created_at,
      adopted: !!r.adopted,
      locatable,
    }
  }

  sources(
    owner: string,
    asset: string,
    query: { cursor?: string; limit: number },
  ): MediaSourcesPage {
    this.requireReady()
    if (!this.store().assetExists(owner, asset))
      throw new MediaIndexError('not_found', '素材不存在')
    const filter = digest([owner, asset])
    const cursor = this.cursor(query.cursor, filter)
    const args: unknown[] = [owner, asset]
    let after = ''
    if (cursor) {
      if (
        !Array.isArray(cursor.keys) ||
        cursor.keys.length !== 3 ||
        !cursor.keys.every((k) => typeof k === 'string')
      )
        throw new MediaIndexError('invalid', '来源游标无效')
      after = ' AND (source_type,source_id,locator)>(?,?,?)'
      args.push(...cursor.keys)
    }
    const rows = this.store().assetSourcePage(after, args, query.limit + 1)
    const shown = rows.slice(0, query.limit),
      last = shown.at(-1)
    const canvasNodes = new Map<string, Set<string>>()
    return {
      items: shown.map((r) => this.source(r, canvasNodes)),
      nextCursor:
        rows.length > query.limit && last
          ? encode({
              filter,
              asOf: Date.now(),
              at: 0,
              id: asset,
              keys: [last.source_type, last.source_id, last.locator],
            })
          : null,
    }
  }
}
