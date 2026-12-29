import { OutputSpool, storedOutputSpoolRefs } from './output-spool'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createWriteStream, fstatSync, type BigIntStats } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Asset, AssetKind, AssetVariant } from '@plein/protocol'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Conn, DB } from '../storage/db'
import { assets } from '../storage/schema'
import { FILMSTRIP_FRAMES } from '@plein/protocol'
import { DataActivity } from '../maintenance/activity'
import {
  audioPeaks,
  audioWaveform,
  hasFfmpeg,
  imageThumb,
  type Probe,
  probeImage,
  probeMedia,
  videoFilmstrip,
  videoPoster,
} from './media'

/** 每种衍生物的文件扩展名与 MIME */
export const VARIANT_TYPES: Record<AssetVariant, { ext: string; mime: string }> = {
  'thumb-256': { ext: 'webp', mime: 'image/webp' },
  'thumb-1024': { ext: 'webp', mime: 'image/webp' },
  poster: { ext: 'webp', mime: 'image/webp' },
  waveform: { ext: 'png', mime: 'image/png' },
  filmstrip: { ext: 'webp', mime: 'image/webp' },
  peaks: { ext: 'json', mime: 'application/json' },
}

/** 第一次请求时才生成的衍生物（只有剪辑时间线用得上，不拖慢上传） */
const LAZY_VARIANTS: Partial<Record<AssetVariant, AssetKind[]>> = {
  filmstrip: ['video'],
  peaks: ['video', 'audio'],
}

/** 浏览器常见但 sharp 处理不了或不该转码的图片，只存原图 */
const PASSTHROUGH_IMAGES = new Set(['image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon'])

export class UploadTooLargeError extends Error {}

type AssetRow = typeof assets.$inferSelect

/** 预设图片必须属于当前账号且由预设入口登记。直接引用普通素材编号无效。 */
export function presetImage(db: Conn, ownerId: string, id: string) {
  return db
    .select({ mime: assets.mime })
    .from(assets)
    .where(
      and(
        eq(assets.owner_id, ownerId),
        eq(assets.id, id),
        eq(assets.kind, 'image'),
        inArray(assets.scope, ['preset', 'both']),
      ),
    )
    .get()
}

/** 素材时长（秒）；没有这条素材时是 undefined */
export function assetDuration(db: DB, ownerId: string, id: string): number | undefined {
  const row = db
    .select({ duration: assets.duration })
    .from(assets)
    .where(and(eq(assets.owner_id, ownerId), eq(assets.id, id)))
    .get()
  return row?.duration ?? undefined
}

function toAsset(r: AssetRow): Asset {
  return {
    id: r.id,
    kind: r.kind,
    mime: r.mime,
    name: r.name,
    size: r.size,
    width: r.width ?? undefined,
    height: r.height ?? undefined,
    duration: r.duration ?? undefined,
    variants: JSON.parse(r.variants) as AssetVariant[],
    createdAt: r.created_at,
  }
}

function normalizeMime(mime: string) {
  const m = mime.split(';')[0]!.trim().toLowerCase()
  return /^[a-z]+\/[a-z0-9][a-z0-9.+-]*$/.test(m) ? m : 'application/octet-stream'
}

function kindOf(mime: string): AssetKind {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return 'file'
}

/**
 * 内容寻址的资产存储：原文件按 SHA-256 放在 assets/<前两位>/<哈希>，
 * 衍生物放在旁边（<哈希>.<衍生物>.<扩展名>）。同一内容只存一份。
 */
export class AssetStore {
  readonly activity = new DataActivity()
  readonly outputSpool: OutputSpool
  private root: string
  private tmp: string
  /** 正在生成的按需衍生物，同一个只跑一次 */
  private pending = new Map<string, Promise<boolean>>()

  constructor(
    private dataDir: string,
    private db: DB,
    private maxSize: number,
  ) {
    this.outputSpool = new OutputSpool(dataDir, this.activity, maxSize)
    this.root = join(dataDir, 'assets')
    this.tmp = join(dataDir, 'tmp')
  }

  async init() {
    await this.outputSpool.init()
    try {
      await this.outputSpool.prune(await storedOutputSpoolRefs(this.db.$client, this.dataDir))
    } catch (error) {
      // 引用不完整时保守保留，不能让恢复清理阻止用户打开已有项目。
      console.warn('[output-spool] 暂存清理已跳过：', (error as Error).message)
    }
    await mkdir(this.root, { recursive: true })
    await rm(this.tmp, { recursive: true, force: true })
    await mkdir(this.tmp, { recursive: true })
  }

  /** 新建一个临时目录（在数据目录内，启动时清空） */
  tempDir(prefix = 'job-') {
    return mkdtemp(join(this.tmp, prefix))
  }

  originalPath(id: string) {
    return join(this.root, id.slice(0, 2), id)
  }

  variantPath(id: string, v: AssetVariant) {
    return join(this.root, id.slice(0, 2), `${id}.${v}.${VARIANT_TYPES[v].ext}`)
  }

  get(ownerId: string, id: string): Asset | null {
    const row = this.db
      .select()
      .from(assets)
      .where(and(eq(assets.owner_id, ownerId), eq(assets.id, id)))
      .get()
    return row ? toAsset(row) : null
  }

  /** 文件内容可以共用，来源归属按账号分别维护。 */
  scope(ownerId: string, id: string) {
    return this.db
      .select({ scope: assets.scope })
      .from(assets)
      .where(and(eq(assets.owner_id, ownerId), eq(assets.id, id)))
      .get()?.scope
  }

  hasPresetImage(ownerId: string, id: string) {
    return !!presetImage(this.db, ownerId, id)
  }

  /** 流式校验已入库原件，不把 URL-only 大视频整份读入内存。 */
  async verifyOriginal(ownerId: string, id: string): Promise<Asset> {
    const asset = this.get(ownerId, id)
    if (!asset) throw new Error(`资产 ${id} 不存在或不属于当前用户`)
    const file = await open(this.originalPath(id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size !== asset.size) throw new Error(`资产 ${id} 原件大小不匹配`)
      const hash = createHash('sha256')
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
      if (hash.digest('hex') !== asset.id) throw new Error(`资产 ${id} 原件哈希不匹配`)
    } finally {
      await file.close()
    }
    return asset
  }

  /** 经所有权和完整性检查读取字节，保持插件公开 outputs.data 合同。 */
  async readOriginal(ownerId: string, id: string): Promise<Uint8Array> {
    const asset = await this.verifyOriginal(ownerId, id)
    return new Uint8Array(await readFile(this.originalPath(asset.id)))
  }

  /** 流式写入临时文件并计算哈希，再移动到内容地址；已存在则直接复用 */
  ingest(...args: Parameters<AssetStore['ingestActive']>) {
    const source = args[1]
    if (!(source instanceof Readable) || !this.activity.busy)
      return this.activity.run(() => this.ingestActive(...args))
    // 等待维护释放写入租约时，文件流可能已经打开失败。把错误交给发起导入的请求。
    let readError: Error | undefined
    const failed = (error: Error) => {
      readError = error
    }
    source.once('error', failed)
    return this.activity.run(async () => {
      source.off('error', failed)
      if (readError) throw readError
      return this.ingestActive(...args)
    })
  }

  /** 在写入或维护租约内流式暂存并计算内容标识。调用方在核对后发布或移除临时文件。 */
  async stageUpload(body: ReadableStream<Uint8Array> | Readable, expectedSize?: number) {
    const tmpFile = join(this.tmp, randomUUID())
    const hash = createHash('sha256')
    let size = 0
    const max = this.maxSize
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length
        if (expectedSize !== undefined && size > expectedSize)
          return cb(new UploadTooLargeError('所选文件大于登记的原件，链接已保留。'))
        if (size > max)
          return cb(new UploadTooLargeError(`文件超过上限 ${Math.round(max / 1048576)} MB`))
        hash.update(chunk)
        cb(null, chunk)
      },
    })
    // 必须在首次 await 前连接源流，避免文件不存在或取消时触发无人处理的 error。
    const input = body instanceof Readable ? body : Readable.fromWeb(body as never)
    const output = createWriteStream(tmpFile, { flags: 'wx', mode: 0o600 })
    let created = false
    let identity: BigIntStats | undefined
    output.once('open', (fd) => {
      created = true
      if (expectedSize === undefined) return
      try {
        identity = fstatSync(fd, { bigint: true })
      } catch (error) {
        output.destroy(error as Error)
      }
    })
    try {
      await pipeline(input, counter, output)
      return { tmpFile, id: hash.digest('hex'), size, identity }
    } catch (err) {
      if (created) await rm(tmpFile, { force: true })
      throw err
    }
  }

  private async ingestActive(
    ownerId: string,
    body: ReadableStream<Uint8Array> | Readable,
    meta: { mime: string; name: string },
  ): Promise<Asset> {
    // 类型来自客户端或插件，不可信：格式不对的一律当作普通文件
    meta = { ...meta, mime: normalizeMime(meta.mime) }
    const { tmpFile, id, size } = await this.stageUpload(body)

    const existing = this.get(ownerId, id)
    if (existing) {
      await rm(tmpFile, { force: true })
      this.insert(this.db, ownerId, { ...existing, name: meta.name })
      return this.get(ownerId, id) ?? existing
    }
    const asset = await this.place(tmpFile, id, size, meta)
    this.insert(this.db, ownerId, asset)
    return this.get(ownerId, id) ?? asset
  }

  /**
   * 把已经算好哈希的本地文件移到内容地址并生成衍生物，不写数据库。
   * 同一内容的文件与衍生物在所有者之间共享；rename 是原子的，并发写入同一内容也安全。
   * 文件要在数据目录的同一个文件系统里（tmp 下），rename 才不会跨盘失败。
   */
  place(...args: Parameters<AssetStore['placeActive']>) {
    return this.activity.run(() => this.placeActive(...args))
  }

  private async placeActive(
    file: string,
    id: string,
    size: number,
    meta: { mime: string; name: string },
  ) {
    meta = { ...meta, mime: normalizeMime(meta.mime) }
    const kind = kindOf(meta.mime)
    const variants: AssetVariant[] = []
    let probe: Probe | null = null
    await mkdir(join(this.root, id.slice(0, 2)), { recursive: true })
    await rename(file, this.originalPath(id))

    const src = this.originalPath(id)
    try {
      ;({ probe } = await this.derive(id, src, kind, meta.mime, variants))
    } catch (err) {
      // 文件损坏或格式不支持：仍然保存原文件，只是没有尺寸和衍生物
      console.warn(`[assets] 处理 ${meta.name} 失败：`, (err as Error).message)
    }

    const asset: Asset = {
      id,
      kind,
      mime: meta.mime,
      name: meta.name,
      size,
      width: probe?.width,
      height: probe?.height,
      duration: probe?.duration,
      variants,
      createdAt: Date.now(),
    }
    return asset
  }

  /** 登记一条资产记录；同一所有者已有同一内容时保留原记录 */
  insert(db: Conn, ownerId: string, asset: Asset, scope: AssetRow['scope'] = 'media') {
    const merged = sql`case when ${assets.scope} = ${scope} then ${assets.scope} else 'both' end`
    db.insert(assets)
      .values({
        id: asset.id,
        scope,
        owner_id: ownerId,
        kind: asset.kind,
        mime: asset.mime,
        name: asset.name,
        size: asset.size,
        width: asset.width ?? null,
        height: asset.height ?? null,
        duration: asset.duration ?? null,
        variants: JSON.stringify(asset.variants),
        created_at: asset.createdAt,
      })
      // 预设上传不恢复已移除的素材。主动从普通入口导入同一文件时，才进入素材列表。
      .onConflictDoUpdate({
        target: [assets.owner_id, assets.id],
        set:
          scope === 'preset'
            ? { scope: merged }
            : {
                scope: merged,
                ...(scope === 'media' ? { removed_at: null } : {}),
                name: sql`case when ${assets.scope} = 'preset' then ${asset.name} else ${assets.name} end`,
              },
      })
      .run()
  }

  /**
   * 确保按需衍生物存在：已有直接返回 true；资产类型不对、没有 ffmpeg 或生成失败返回 false。
   * 生成后记进所有持有该内容的记录里（同一内容的衍生物本来就是共享的）。
   */
  ensureVariant(asset: Asset, v: AssetVariant): Promise<boolean> {
    return this.activity.run(() => this.ensureVariantActive(asset, v))
  }

  private async ensureVariantActive(asset: Asset, v: AssetVariant): Promise<boolean> {
    if (asset.variants.includes(v)) return true
    if (!LAZY_VARIANTS[v]?.includes(asset.kind) || !(await hasFfmpeg())) return false
    const key = `${asset.id}.${v}`
    let job = this.pending.get(key)
    if (!job) {
      job = this.makeLazy(asset, v).finally(() => this.pending.delete(key))
      this.pending.set(key, job)
    }
    return job
  }

  private async makeLazy(asset: Asset, v: AssetVariant) {
    const src = this.originalPath(asset.id)
    const out = this.variantPath(asset.id, v)
    const exists = await stat(out).then(
      () => true,
      () => false,
    )
    if (!exists) {
      const part = `${out}.${randomUUID()}.part`
      try {
        if (v === 'filmstrip') {
          if (!asset.duration || !asset.width) return false
          await videoFilmstrip(src, part, asset.duration, FILMSTRIP_FRAMES)
        } else {
          const probe = await probeMedia(src)
          if (!probe.hasAudio) return false
          await audioPeaks(src, part)
        }
        await rename(part, out)
      } catch (err) {
        await rm(part, { force: true })
        console.warn(`[assets] 生成 ${v} 失败：`, (err as Error).message)
        return false
      }
    }
    const rows = this.db.select().from(assets).where(eq(assets.id, asset.id)).all()
    for (const r of rows) {
      const list = JSON.parse(r.variants) as AssetVariant[]
      if (list.includes(v)) continue
      this.db
        .update(assets)
        .set({ variants: JSON.stringify([...list, v]) })
        .where(and(eq(assets.id, r.id), eq(assets.owner_id, r.owner_id)))
        .run()
    }
    return true
  }

  /** 读取元数据并生成衍生物；已存在的衍生物跳过 */
  private async derive(
    id: string,
    src: string,
    kind: AssetKind,
    mime: string,
    variants: AssetVariant[],
  ): Promise<{ probe: Probe | null }> {
    const make = async (v: AssetVariant, fn: (out: string) => Promise<void>) => {
      const out = this.variantPath(id, v)
      const ok = await stat(out).then(
        () => true,
        () => false,
      )
      if (!ok) {
        const part = `${out}.${randomUUID()}.part`
        try {
          await fn(part)
          await rename(part, out)
        } finally {
          await rm(part, { force: true })
        }
      }
      variants.push(v)
    }

    if (kind === 'image' && !PASSTHROUGH_IMAGES.has(mime)) {
      const probe = await probeImage(src)
      await make('thumb-256', (out) => imageThumb(src, out, 256))
      await make('thumb-1024', (out) => imageThumb(src, out, 1024))
      return { probe }
    }
    if ((kind === 'video' || kind === 'audio') && (await hasFfmpeg())) {
      const probe = await probeMedia(src)
      if (kind === 'video' && probe.hasVideo)
        await make('poster', (out) => videoPoster(src, out, probe.duration))
      if (kind === 'audio' && probe.hasAudio)
        await make('waveform', (out) => audioWaveform(src, out))
      return { probe }
    }
    return { probe: null }
  }
}
