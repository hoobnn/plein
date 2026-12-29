import { OutputSpool, storedOutputSpoolRefs } from './output-spool'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createWriteStream, fstatSync, type BigIntStats } from 'node:fs'
import { mkdir, mkdtemp, open, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Asset, AssetKind, AssetVariant } from '@plein/protocol'
import { and, eq, inArray, sql } from 'drizzle-orm'
import sharp from 'sharp'
import type { Conn, DB } from '../storage/db'
import { assets } from '../storage/schema'
import { FILMSTRIP_FRAMES } from '@plein/protocol'
import { DataActivity } from '../maintenance/activity'
import { assertInsideDataDir, hashFile } from '../maintenance/files'
import { Limiter } from '../plugins/limiter'
import {
  audioPeaks,
  audioWaveform,
  hasFfmpeg,
  imageThumb,
  type Probe,
  probeImage,
  probeMedia,
  videoAudioPreview,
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
  'audio-preview': { ext: 'm4a', mime: 'audio/mp4' },
}

/** 首次请求生成时间线衍生物，也允许补回遗失的缩略图、封面和波形。 */
const VARIANT_KINDS: Record<AssetVariant, AssetKind[]> = {
  'thumb-256': ['image'],
  'thumb-1024': ['image'],
  poster: ['video'],
  waveform: ['audio'],
  filmstrip: ['video'],
  peaks: ['video', 'audio'],
  'audio-preview': ['video'],
}

/** 浏览器常见但 sharp 处理不了或不该转码的图片，只存原图 */
const PASSTHROUGH_IMAGES = new Set(['image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon'])

export class UploadTooLargeError extends Error {}

/** 已确认没有音轨，预览端无需再下载原视频尝试解码。 */
export class NoAudioTrackError extends Error {}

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
export function assetDuration(
  db: DB,
  ownerId: string,
  id: string,
  video = false,
): number | undefined {
  const row = db
    .select({ duration: assets.duration, videoDuration: assets.video_duration })
    .from(assets)
    .where(and(eq(assets.owner_id, ownerId), eq(assets.id, id)))
    .get()
  return (video ? row?.videoDuration : undefined) ?? row?.duration ?? undefined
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
    videoDuration: r.video_duration ?? undefined,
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

/** 预设上传和项目包共用同一套静态图片检查。先实际解码，再按内容登记格式。 */
export async function presetImageFormat(file: string) {
  const image = sharp(file)
  const meta = await image.metadata().catch(() => null)
  if (!meta || !['jpeg', 'png', 'webp'].includes(meta.format) || (meta.pages ?? 1) > 1) return
  const decoded = await image
    .resize(1, 1)
    .toBuffer()
    .catch(() => null)
  if (decoded) return meta.format
}

async function rasterMime(file: string) {
  const meta = await sharp(file)
    .metadata()
    .catch(() => null)
  if (!meta) return
  if (['jpeg', 'png', 'webp', 'gif', 'tiff'].includes(meta.format)) return 'image/' + meta.format
  if (meta.format === 'heif' && meta.compression === 'av1') return 'image/avif'
}

async function matchesOriginal(file: string, asset: Asset) {
  const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return info?.isFile() && info.size === asset.size && (await hashFile(file)) === asset.id
}

async function hasVariantFile(path: string) {
  return stat(path).then(
    (info) => info.isFile() && info.size > 0,
    () => false,
  )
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
  private metadataReads = new Map<string, Promise<void>>()
  private metadataLimit = new Limiter(4)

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

  /** 仅在旧视频第一次需要时间线元信息时探测，避免迁移时同步扫描整个素材库。 */
  async getMetadata(ownerId: string, id: string): Promise<Asset | null> {
    const asset = this.get(ownerId, id)
    if (asset?.kind !== 'video' || asset.videoDuration !== undefined) return asset
    const key = `${ownerId}:${id}`
    let read = this.metadataReads.get(key)
    if (!read) {
      read = this.activity
        .run(() =>
          this.metadataLimit.run(async () => {
            // 旧文件可能不可读或当前环境没有 ffprobe，仍返回已有的元信息。
            const info = await probeMedia(this.originalPath(id)).catch(() => undefined)
            if (!info?.videoDuration) return
            this.db
              .update(assets)
              .set({ video_duration: info.videoDuration })
              .where(and(eq(assets.owner_id, ownerId), eq(assets.id, id), eq(assets.kind, 'video')))
              .run()
          }),
        )
        .finally(() => this.metadataReads.delete(key))
      this.metadataReads.set(key, read)
    }
    await read
    return this.get(ownerId, id)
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

  /** 返回字节时校验同一份缓冲区，仅验证引用时流式计算，避免把大视频读入内存。 */
  private async checkedOriginal(ownerId: string, id: string, load: boolean) {
    const asset = this.get(ownerId, id)
    if (!asset) throw new Error(`资产 ${id} 不存在或不属于当前用户`)
    const file = await open(this.originalPath(id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size !== asset.size) throw new Error(`资产 ${id} 原件大小不匹配`)
      const hash = createHash('sha256')
      const bytes = load ? await file.readFile() : undefined
      if (bytes) hash.update(bytes)
      else for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
      if (hash.digest('hex') !== asset.id) throw new Error(`资产 ${id} 原件哈希不匹配`)
      return { asset, bytes }
    } finally {
      await file.close()
    }
  }

  async verifyOriginal(ownerId: string, id: string): Promise<Asset> {
    return (await this.checkedOriginal(ownerId, id, false)).asset
  }

  /** 经所有权和完整性检查读取字节，保持插件公开 outputs.data 合同。 */
  async readOriginal(ownerId: string, id: string): Promise<Uint8Array> {
    const bytes = (await this.checkedOriginal(ownerId, id, true)).bytes!
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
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

    try {
      const existing = this.get(ownerId, id)
      // 老记录可能由缺少 MIME 的导入创建。只接受能从内容识别的图片，不凭新文件名或请求头升级。
      const detect = existing ? existing.kind === 'file' : meta.mime === 'application/octet-stream'
      const mime = detect ? await rasterMime(tmpFile) : undefined
      let asset: Asset
      if (existing && !mime) {
        await this.reuseOriginal(existing, tmpFile)
        asset = { ...existing, name: meta.name }
      } else {
        asset = await this.place(tmpFile, id, size, { ...meta, mime: mime ?? meta.mime })
        if (mime && !asset.variants.includes('thumb-256')) {
          // 只有可解码的图片才从普通文件升级。
          asset = existing ?? { ...asset, kind: 'file', mime: meta.mime }
        }
      }
      this.insert(this.db, ownerId, asset)
      return this.get(ownerId, id) ?? asset
    } finally {
      await rm(tmpFile, { force: true })
    }
  }

  /** 在上传或项目导入的写入租约内复用原件。缺件、截断和同长度损坏都从暂存副本原子补回。 */
  async reuseOriginal(asset: Asset, staged: string) {
    const { id } = asset
    await assertInsideDataDir(this.dataDir, `assets/${id.slice(0, 2)}/${id}`)
    if (await matchesOriginal(this.originalPath(id), asset)) return
    if (!(await matchesOriginal(staged, asset)))
      throw new Error(`资产 ${id} 暂存副本与登记信息不符`)
    await mkdir(join(this.root, id.slice(0, 2)), { recursive: true })
    await rename(staged, this.originalPath(id))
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
      videoDuration: kind === 'video' ? probe?.videoDuration : undefined,
      variants,
      createdAt: Date.now(),
    }
    return asset
  }

  /** 项目包可能命中旧库的普通文件。复用已核验的原件，只按可解码的实际内容升级。 */
  async recoverImage(asset: Asset): Promise<Asset | undefined> {
    const src = this.originalPath(asset.id)
    const mime = await rasterMime(src)
    if (!mime) return
    const variants: AssetVariant[] = []
    const info = await this.derive(asset.id, src, 'image', mime, variants).catch(() => null)
    if (!info || !variants.includes('thumb-256')) return
    return {
      ...asset,
      kind: 'image',
      mime,
      width: info.probe?.width,
      height: info.probe?.height,
      variants,
    }
  }

  /** 登记一条资产记录；同一所有者已有同一内容时保留原记录 */
  insert(
    db: Conn,
    ownerId: string,
    asset: Asset,
    scope: AssetRow['scope'] = 'media',
    options: { preserveRemoval?: boolean } = {},
  ) {
    const merged = sql`case when ${assets.scope} = ${scope} then ${assets.scope} else 'both' end`
    const upgrade = asset.kind === 'image' && asset.variants.includes('thumb-256')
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
        video_duration: asset.videoDuration ?? null,
        variants: JSON.stringify(asset.variants),
        created_at: asset.createdAt,
      })
      // 预设上传不恢复已移除的素材。主动从普通入口导入同一文件时，才进入素材列表。
      .onConflictDoUpdate({
        target: [assets.owner_id, assets.id],
        set: {
          scope: merged,
          ...(scope === 'media' && !options.preserveRemoval ? { removed_at: null } : {}),
          ...(asset.kind === 'video' && asset.videoDuration !== undefined
            ? {
                video_duration: sql`case when ${assets.kind} = 'video' then coalesce(${assets.video_duration}, excluded.video_duration) else ${assets.video_duration} end`,
              }
            : {}),
          ...(scope !== 'preset'
            ? {
                name: sql`case when ${assets.scope} = 'preset' or (${scope} = 'media' and ${assets.name} = 'untitled') then excluded.name else ${assets.name} end`,
              }
            : {}),
          ...(upgrade
            ? {
                kind: sql`case when ${assets.kind} = 'file' then excluded.kind else ${assets.kind} end`,
                mime: sql`case when ${assets.kind} = 'file' then excluded.mime else ${assets.mime} end`,
                width: sql`case when ${assets.kind} = 'file' then excluded.width else ${assets.width} end`,
                height: sql`case when ${assets.kind} = 'file' then excluded.height else ${assets.height} end`,
                duration: sql`case when ${assets.kind} = 'file' then excluded.duration else ${assets.duration} end`,
                video_duration: sql`case when ${assets.kind} = 'file' then excluded.video_duration else ${assets.video_duration} end`,
                variants: sql`case when ${assets.kind} = 'file' then excluded.variants else ${assets.variants} end`,
              }
            : {}),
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
    if (!VARIANT_KINDS[v].includes(asset.kind) || PASSTHROUGH_IMAGES.has(asset.mime)) return false
    const key = `${asset.id}.${v}`
    let job = this.pending.get(key)
    if (!job) {
      job = this.makeLazy(asset, v).finally(() => this.pending.delete(key))
      this.pending.set(key, job)
    }
    return job
  }

  private async makeLazy(asset: Asset, v: AssetVariant) {
    const out = this.variantPath(asset.id, v)
    const exists = await hasVariantFile(out)
    if (exists && asset.variants.includes(v)) return true
    const available = exists || (await this.rebuildVariant(asset, v, out))
    const rows = this.db.select().from(assets).where(eq(assets.id, asset.id)).all()
    for (const r of rows) {
      const list = JSON.parse(r.variants) as AssetVariant[]
      if (list.includes(v) === available || (available && !VARIANT_KINDS[v].includes(r.kind)))
        continue
      const variants = available ? [...list, v] : list.filter((name) => name !== v)
      this.db
        .update(assets)
        .set({ variants: JSON.stringify(variants) })
        .where(and(eq(assets.id, r.id), eq(assets.owner_id, r.owner_id)))
        .run()
    }
    return available
  }

  private async rebuildVariant(asset: Asset, v: AssetVariant, out: string) {
    const src = this.originalPath(asset.id)
    const part = `${out}.${randomUUID()}.part`
    try {
      if (asset.kind !== 'image' && !(await hasFfmpeg())) return false
      // 补回丢失文件前确认原件完好。首次生成时间线衍生物时不额外通读大视频。
      if (
        (asset.variants.includes(v) ||
          (v !== 'filmstrip' && v !== 'peaks' && v !== 'audio-preview')) &&
        !(await matchesOriginal(src, asset))
      )
        return false
      if (v === 'thumb-256' || v === 'thumb-1024') {
        await imageThumb(src, part, v === 'thumb-256' ? 256 : 1024)
      } else if (v === 'filmstrip') {
        const duration = asset.videoDuration ?? asset.duration
        if (!duration || !asset.width) return false
        await videoFilmstrip(src, part, duration, FILMSTRIP_FRAMES)
      } else {
        const probe = await probeMedia(src)
        if (v === 'poster') {
          if (!probe.hasVideo) return false
          await videoPoster(src, part, probe.videoDuration ?? probe.duration)
        } else if (v === 'audio-preview') {
          if (!probe.hasAudio) throw new NoAudioTrackError()
          await videoAudioPreview(src, part, probe.audioCodecs?.[0] === 'aac')
        } else {
          if (!probe.hasAudio) return false
          if (v === 'waveform') await audioWaveform(src, part)
          else await audioPeaks(src, part)
        }
      }
      if (!(await hasVariantFile(part))) return false
      await rename(part, out)
      return true
    } catch (err) {
      if (err instanceof NoAudioTrackError) throw err
      console.warn(`[assets] 生成 ${v} 失败：`, (err as Error).message)
      return false
    } finally {
      await rm(part, { force: true })
    }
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
      const ok = await hasVariantFile(out)
      if (!ok) {
        const part = `${out}.${randomUUID()}.part`
        try {
          await fn(part)
          await rename(part, out)
        } catch (err) {
          // 衍生物可以按需重建，生成失败不能丢掉已探测的尺寸、时长或其他衍生物。
          console.warn(`[assets] 生成 ${v} 失败：`, (err as Error).message)
          await rm(part, { force: true }).catch((error: Error) =>
            console.warn(`[assets] 清理 ${v} 临时文件失败：`, error.message),
          )
          return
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
        await make('poster', (out) => videoPoster(src, out, probe.videoDuration ?? probe.duration))
      if (kind === 'audio' && probe.hasAudio)
        await make('waveform', (out) => audioWaveform(src, out))
      return { probe }
    }
    return { probe: null }
  }
}
