import type { MediaSource } from '@plein/protocol'
import type { DB } from '../storage/db'

/**
 * 素材索引的存储模块：索引表（media_sources / media_index_meta）的读写，
 * 以及重建投影时读源表的查询，都收在这里。
 * 见 CONTRIBUTING.md「结构调整约定 › 数据访问」。
 *
 * 索引是派生数据：资产清单是事实来源，本表可从文档、任务、资产库和检查点完整重建。
 */

/** 索引表的一行来源 */
export interface SourceRow {
  owner_id: string
  asset_id: string
  source_type: MediaSource['type']
  source_id: string
  locator: string
  project_id: string | null
  canvas_id: string | null
  node_id: string | null
  result_id: string | null
  label: string
  created_at: number
  adopted: number
}

/** 显式引用可先于文件入库，只在建立索引时区分。 */
export type SourceReference = SourceRow & { explicit?: boolean }

/** 索引的构建状态 */
export interface IndexMetaRow {
  version: number
  completed_at: number | null
}

/** 把用户输入里的 LIKE 通配符转义掉 */
const literalLike = (text: string) =>
  `%${text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`

export class MediaIndexStore {
  constructor(private db: DB) {}
  rows<T>(sql: string, ...args: unknown[]): T[] {
    return this.db.$client.prepare(sql).all(...args) as T[]
  }

  one<T>(sql: string, ...args: unknown[]): T | undefined {
    return this.db.$client.prepare(sql).get(...args) as T | undefined
  }

  run(sql: string, ...args: unknown[]) {
    return this.db.$client.prepare(sql).run(...args)
  }

  // ── 索引表 ────────────────────────────────────────

  /** 索引是否建完 */
  meta(): IndexMetaRow | undefined {
    return this.one<IndexMetaRow>('SELECT version, completed_at FROM media_index_meta WHERE id = 1')
  }

  /** 标记索引未完成 */
  markIncomplete(version: number): void {
    this.run(
      'INSERT INTO media_index_meta(id,version,completed_at) VALUES(1,?,NULL) ON CONFLICT(id) DO UPDATE SET version=excluded.version,completed_at=NULL',
      version,
    )
  }

  /** 标记索引建完 */
  markComplete(version: number): void {
    this.run('UPDATE media_index_meta SET version=?,completed_at=? WHERE id=1', version, Date.now())
  }

  /** 清空索引，准备整表重建 */
  clearSources(): void {
    this.run('DELETE FROM media_sources')
  }

  /**
   * 显式引用可先于原件入库。读取以当前账号的素材表和用途为准，补回后立即显现。
   * 参数里偶然出现的哈希仍只在素材已属于该账号时建立来源。
   */
  replaceSources(type: MediaSource['type'], id: string, rows: SourceReference[]): void {
    this.db.$client.transaction(() => {
      this.run('DELETE FROM media_sources WHERE source_type=? AND source_id=?', type, id)
      const put = this.db.$client.prepare(
        'INSERT OR IGNORE INTO media_sources(owner_id,asset_id,source_type,source_id,locator,project_id,canvas_id,node_id,result_id,label,created_at,adopted) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ? OR EXISTS(SELECT 1 FROM assets WHERE owner_id=? AND id=?)',
      )
      for (const r of rows)
        put.run(
          r.owner_id,
          r.asset_id,
          r.source_type,
          r.source_id,
          r.locator,
          r.project_id,
          r.canvas_id,
          r.node_id,
          r.result_id,
          r.label,
          r.created_at,
          r.adopted,
          r.explicit ? 1 : 0,
          r.owner_id,
          r.asset_id,
        )
    })()
  }

  /** 画布和它的任务已被级联删除，命名检查点仍属项目。 */
  dropCanvasSources(id: string) {
    this.run("DELETE FROM media_sources WHERE canvas_id=? AND source_type IN ('canvas','job')", id)
  }

  /** 项目可能已经没有画布。检查点随项目删除，资产库条目则解除项目归属。 */
  dropProjectSources(owner: string, id: string) {
    this.db.$client.transaction(() => {
      this.run(
        "DELETE FROM media_sources WHERE owner_id=? AND project_id=? AND source_type='checkpoint'",
        owner,
        id,
      )
      this.run(
        "UPDATE media_sources SET project_id=NULL WHERE owner_id=? AND project_id=? AND source_type='library'",
        owner,
        id,
      )
    })()
  }

  /** 全量重建收尾时核对清单，日常读取不再扫描整张索引。 */
  purgeDeletedSources(): void {
    for (const [kind, table] of [
      ['canvas', 'canvases'],
      ['job', 'jobs'],
      ['library', 'library_items'],
      ['checkpoint', 'canvas_checkpoints'],
    ] as const)
      this.run(
        `DELETE FROM media_sources WHERE source_type=? AND NOT EXISTS(SELECT 1 FROM ${table} t WHERE t.id=media_sources.source_id AND t.owner_id=media_sources.owner_id)`,
        kind,
      )
    this.run(
      "UPDATE media_sources SET project_id=(SELECT project_id FROM library_items WHERE id=media_sources.source_id) WHERE source_type='library' AND project_id IS NOT (SELECT project_id FROM library_items WHERE id=media_sources.source_id)",
    )
  }

  // ── 重建时的源表读取 ──────────────────────────────

  /** 源表里所有可投影记录的 id */
  sourceIds(table: 'canvases' | 'jobs' | 'library_items' | 'canvas_checkpoints'): string[] {
    return this.rows<{ id: string }>(`SELECT id FROM ${table}`).map((r) => r.id)
  }

  /** 画布 */
  canvas(id: string) {
    return this.one<{
      owner_id: string
      project_id: string | null
      title: string
      created_at: number
    }>('SELECT owner_id,project_id,title,created_at FROM canvases WHERE id=?', id)
  }

  /** 任务 */
  job(id: string) {
    return this.one<{
      owner_id: string
      canvas_id: string
      project_id: string | null
      node_id: string
      node_type: string
      title: string
      calls: string
      recovery: string | null
      created_at: number
    }>(
      'SELECT j.*,c.project_id,c.title FROM jobs j JOIN canvases c ON c.id=j.canvas_id AND c.owner_id=j.owner_id WHERE j.id=?',
      id,
    )
  }

  /** 资产库条目 */
  library(id: string) {
    return this.one<{
      owner_id: string
      project_id: string | null
      name: string
      data: string
      created_at: number
    }>('SELECT * FROM library_items WHERE id=?', id)
  }

  /** 检查点 */
  checkpoint(id: string) {
    return this.one<{
      id: string
      owner_id: string
      project_id: string
      name: string
      created_at: number
      missing_assets: string | null
    }>(
      'SELECT id,owner_id,project_id,name,created_at,missing_assets FROM canvas_checkpoints WHERE id=?',
      id,
    )
  }

  /** 检查点引用的素材 */
  checkpointAssets(id: string) {
    return this.rows<{ asset_id: string }>(
      'SELECT asset_id FROM checkpoint_assets WHERE checkpoint_id=?',
      id,
    )
  }

  // ── 素材库查询 ────────────────────────────────────

  /** 项目是否存在 */
  projectExists(owner: string, id: string): boolean {
    return !!this.one('SELECT id FROM projects WHERE id=? AND owner_id=?', id, owner)
  }

  /** 画布的最后修改时间；不存在时没有。每次写入文档都会更新它 */
  canvasUpdatedAt(id: string, owner: string): number | undefined {
    return this.one<{ updated_at: number }>(
      'SELECT updated_at FROM canvases WHERE id=? AND owner_id=?',
      id,
      owner,
    )?.updated_at
  }

  /** 素材是否存在 */
  assetExists(owner: string, id: string): boolean {
    return !!this.one(
      "SELECT id FROM assets WHERE owner_id=? AND id=? AND scope!='preset'",
      owner,
      id,
    )
  }

  /** 按条件分页列出素材 */
  listAssets(
    query: {
      owner: string
      asOf: number
      kind?: string
      projectId?: string
      adopted?: boolean
      removed?: boolean
      q?: string
      cursor?: Record<string, unknown> | null
    },
    limit: number,
  ) {
    const conditions = [
      'a.owner_id=?',
      "a.scope!='preset'",
      "a.kind IN ('image','video','audio')",
      'a.created_at<=?',
    ]
    conditions.push(`a.removed_at IS ${query.removed ? 'NOT NULL' : 'NULL'}`)
    const args: unknown[] = [query.owner, query.asOf]
    if (query.kind) {
      conditions.push('a.kind=?')
      args.push(query.kind)
    }
    if (query.projectId || query.adopted) {
      // 两个条件要命中同一来源，其他项目采用该文件不改变本项目的候选状态。
      conditions.push(
        `EXISTS(SELECT 1 FROM media_sources s WHERE s.owner_id=a.owner_id AND s.asset_id=a.id${query.projectId ? ' AND s.project_id=?' : ''}${query.adopted ? ' AND s.adopted=1' : ''})`,
      )
      if (query.projectId) args.push(query.projectId)
    }
    // 空格隔开的几个词都要匹配：文件名、来源（镜头描述、主体名）或所属项目
    for (const word of (query.q ?? '').split(/\s+/).filter(Boolean)) {
      conditions.push(
        "(a.name LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM media_sources s LEFT JOIN projects p ON p.id=s.project_id WHERE s.owner_id=a.owner_id AND s.asset_id=a.id AND (s.label LIKE ? ESCAPE '\\' OR p.title LIKE ? ESCAPE '\\')))",
      )
      args.push(literalLike(word), literalLike(word), literalLike(word))
    }
    if (query.cursor) {
      conditions.push('(a.created_at<? OR (a.created_at=? AND a.id<?))')
      args.push(query.cursor.at, query.cursor.at, query.cursor.id)
    }
    return this.rows<Record<string, unknown>>(
      `SELECT a.* FROM assets a WHERE ${conditions.join(' AND ')} ORDER BY a.created_at DESC,a.id DESC LIMIT ?`,
      ...args,
      limit,
    )
  }

  /** 从列表删除或恢复显示；文件和引用都不动 */
  setRemoved(owner: string, ids: string[], at: number | null): string[] {
    return this.rows<{ id: string }>(
      `UPDATE assets SET removed_at=? WHERE owner_id=? AND scope!='preset'
       AND removed_at IS ${at === null ? 'NOT NULL' : 'NULL'}
       AND id IN (${ids.map(() => '?').join(',')}) RETURNING id`,
      at,
      owner,
      ...ids,
    ).map((row) => row.id)
  }

  /** 一批素材各自的来源数 */
  sourceCounts(owner: string, assetIds: string[]) {
    const placeholders = assetIds.map(() => '?').join(',')
    return this.rows<{ asset_id: string; n: number }>(
      `SELECT asset_id, count(*) n FROM media_sources WHERE owner_id=? AND asset_id IN (${placeholders}) GROUP BY asset_id`,
      owner,
      ...assetIds,
    )
  }

  /** 一批素材的来源行：每个素材在 SQL 层只取前三条 */
  assetSources(owner: string, assetIds: string[]) {
    const placeholders = assetIds.map(() => '?').join(',')
    return this.rows<SourceRow>(
      // 每个素材只在 SQL 层取前三条来源：来源多的素材不会把整页的行都拉进内存。
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY asset_id ORDER BY source_type,source_id,locator
         ) AS rn
         FROM media_sources
         WHERE owner_id=? AND asset_id IN (${placeholders})
       ) WHERE rn<=3 ORDER BY asset_id,source_type,source_id,locator`,
      owner,
      ...assetIds,
    )
  }

  /** 一个素材的来源行，分页 */
  assetSourcePage(after: string, args: unknown[], limit: number) {
    return this.rows<SourceRow>(
      `SELECT * FROM media_sources WHERE owner_id=? AND asset_id=?${after} ORDER BY source_type,source_id,locator LIMIT ?`,
      ...args,
      limit,
    )
  }
}
