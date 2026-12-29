import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ProjectPackageManifest, type PackageFile } from '@plein/protocol'
import { PROJECT_DIRECTORY_FOLDER as managedFolder } from '@plein/protocol/local-server'
import { sha256 } from '../hash'
import { assertInsideDataDir, hashFile, safeRelative } from '../maintenance/files'
import type { DirectoryBinding } from './directory-store'
import { planExport } from './package-export'
import { MANIFEST, MANIFEST_LIMIT, type PackageDeps } from './package-types'

const invalid = '目录中的 Plein 文件夹不属于此项目或已被更换。请选择其他目录，原内容已保留。'
const unavailable = '项目目录不可用，请连接存储设备或重新选择目录。'
const optionalStat = (path: string) =>
  lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null
    throw e
  })

export function containsPath(parent: string, path: string) {
  const rel = relative(parent, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

async function checkFolder(path: string) {
  if (!(await optionalStat(path))?.isDirectory() || (await realpath(path)) !== path)
    throw new Error(unavailable)
}

type Snapshot = ProjectPackageManifest & { directoryId: string }

const changed =
  '项目目录中的清单与上次同步不一致。已保留磁盘上的版本，请选择其他目录，或核对后解除关联并重新选择。'

async function readManifest(root: string) {
  await checkFolder(root)
  const path = join(root, MANIFEST)
  const file = await optionalStat(path)
  if (!file?.isFile() || file.size > MANIFEST_LIMIT) throw new Error(invalid)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

async function readSnapshot(root: string, projectId: string, expected?: string) {
  let snapshot: Snapshot
  let marker: string
  try {
    const content = await readManifest(root)
    marker = sha256(content)
    snapshot = JSON.parse(content) as Snapshot
  } catch {
    throw new Error(invalid)
  }
  // 备份恢复或另一份数据目录也可能指向这里。只有本库最后写入的版本允许继续自动同步。
  if (expected && marker !== expected) throw new Error(changed)
  if (
    !snapshot ||
    typeof snapshot.directoryId !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(snapshot.directoryId) ||
    snapshot.project?.id !== projectId ||
    !ProjectPackageManifest.safeParse(snapshot).success
  )
    throw new Error(invalid)
  return { snapshot, marker }
}

// 文档可变，用内容指纹区分两次写入。在新清单发布前，旧清单中的每个文件都可读。
function documents(m: ProjectPackageManifest) {
  return [
    ...m.canvases.map((c) => c.file),
    ...m.checkpoints.map((c) => c.file),
    ...(m.history ? [m.history] : []),
  ]
}

const managedDocument =
  /^(?:canvases\/\d{1,6}-[a-f0-9]{64}\.yjs|checkpoints\/\d{1,6}-[a-f0-9]{64}\.json|history\/jobs-[a-f0-9]{64}\.json)$/

async function copyAsset(src: string, dest: string, sha: string) {
  const source = await open(src, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const hash = createHash('sha256')
    const out = await open(dest, 'wx', 0o600)
    const stream = source.createReadStream()
    stream.on('data', (chunk) => hash.update(chunk))
    try {
      await pipeline(stream, out.createWriteStream())
    } finally {
      await out.close()
    }
    if (hash.digest('hex') !== sha) throw new Error('素材内容与记录不符，已停止同步。')
  } finally {
    await source.close()
  }
}

async function writeEntry(
  root: string,
  file: PackageFile,
  data: string | Uint8Array,
  verifiedAt?: number,
) {
  if (!safeRelative(file.path)) throw new Error(invalid)
  const path = join(root, file.path)
  await assertInsideDataDir(root, file.path)
  const exists = await optionalStat(path)
  if (exists) {
    // 只复用上次确认过且此后未发生变化的文件。替换成相同长度的素材也要重新校验。
    const unchanged =
      verifiedAt !== undefined && exists.ctimeMs < verifiedAt && exists.mtimeMs < verifiedAt
    if (
      !exists.isFile() ||
      exists.size !== file.size ||
      (!unchanged && (await hashFile(path)) !== file.sha256)
    )
      throw new Error(`项目目录中的 ${file.path} 已被改动，原内容已保留。`)
    return
  }
  const part = join(dirname(path), '.' + randomUUID() + '.part')
  try {
    if (typeof data === 'string') await copyAsset(data, part, file.sha256)
    else await writeFile(part, data, { flag: 'wx', mode: 0o600 })
    await checkFolder(dirname(path))
    await rename(part, path)
  } finally {
    await rm(part, { force: true })
  }
}

async function pruneDocuments(root: string, previous: Snapshot, next: Snapshot) {
  const live = new Set(documents(next).map((file) => file.path))
  for (const file of documents(previous)) {
    if (live.has(file.path) || !managedDocument.test(file.path) || !file.path.includes(file.sha256))
      continue
    await assertInsideDataDir(root, file.path)
    const path = join(root, file.path)
    if ((await optionalStat(path))?.isFile() && (await hashFile(path)) === file.sha256)
      await rm(path)
  }
}

/** 仅在用户主动选目录时创建受管子目录。设备断开、目录被替换时不能在原路径重建。 */
export async function writeProjectDirectory(
  deps: PackageDeps,
  owner: string,
  projectId: string,
  path: string,
  binding?: DirectoryBinding,
): Promise<DirectoryBinding> {
  await checkFolder(path)
  const target = join(path, managedFolder)
  const data = await realpath(deps.dataDir)
  if (containsPath(data, path) || containsPath(target, data))
    throw new Error('项目目录不能与 Plein 数据目录重叠。')
  const last =
    binding || (await optionalStat(target))
      ? await readSnapshot(target, projectId, binding?.marker)
      : null
  const previous = last?.snapshot
  const plan = await planExport(deps, owner, projectId, 'all', 'directory')
  if (!plan) throw new Error('项目不存在')
  if (plan.manifest.missing.length)
    throw new Error(
      `项目缺少 ${plan.manifest.missing.length} 个引用，请在项目包导出预览中检查后重试。`,
    )
  const snapshot: Snapshot = {
    ...plan.manifest,
    directoryId: previous?.directoryId ?? randomUUID(),
  }
  const root = previous ? target : await mkdtemp(join(path, '.plein-'))
  let staged = !previous
  try {
    for (const name of ['canvases', 'checkpoints', 'assets', 'history']) {
      const dir = join(root, name)
      if (!(await optionalStat(dir))) await mkdir(dir, { mode: 0o700 })
      await checkFolder(dir)
    }
    const known = new Set(binding && previous ? previous.assets.map((a) => a.id) : [])
    for (const { file } of snapshot.assets) {
      await writeEntry(
        root,
        file,
        plan.files.get(file.path)!,
        known.has(file.sha256) ? binding?.synced_at : undefined,
      )
    }
    for (const file of documents(snapshot)) {
      const data = plan.blobs.get(file.path)!
      file.path = file.path.replace(/\./, '-' + file.sha256 + '.')
      await writeEntry(root, file, data)
    }
    // 单纯重启或其他项目修改了资产库时，避免无意义地重写清单和改变副本版本。
    if (
      binding &&
      previous &&
      sha256(JSON.stringify({ ...snapshot, createdAt: previous.createdAt }, null, 2)) ===
        binding.marker
    ) {
      if (sha256(await readManifest(root)) !== binding.marker) throw new Error(changed)
      return { ...binding, synced_at: Date.now() }
    }
    const content = JSON.stringify(snapshot, null, 2)
    if (Buffer.byteLength(content) > MANIFEST_LIMIT) throw new Error('项目清单过大，无法同步。')
    await checkFolder(root)
    const part = join(root, '.' + randomUUID() + '.part')
    try {
      await writeFile(part, content, { flag: 'wx', mode: 0o600 })
      if (last && sha256(await readManifest(root)) !== last.marker) throw new Error(changed)
      await rename(part, join(root, MANIFEST))
    } finally {
      await rm(part, { force: true })
    }
    if (staged) {
      if (await optionalStat(target)) throw new Error(invalid)
      await rename(root, target)
      staged = false
    } else if (previous) {
      // 清单已经原子切换。只回收上版的未修改文档，旧素材和用户的其他文件始终保留。
      await pruneDocuments(root, previous, snapshot).catch(() => {})
    }
    return { project_id: projectId, path, marker: sha256(content), synced_at: Date.now() }
  } finally {
    if (staged) await rm(root, { recursive: true, force: true })
  }
}
