import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, open } from 'node:fs/promises'
import { join } from 'node:path'
import { type RemoteMedia } from '@plein/protocol'
import { probeImage, probeMedia } from '../assets/media'
import type { AssetStore } from '../assets/store'
import type { ExternalMediaProvider } from './media-provider'
/** Detect the container from bytes before giving it to a decoder. Remote URLs,
 * playlists, SVGs and arbitrary files do not represent an importable media stream. */
function containerMime(b: Buffer, kind: RemoteMedia['kind']) {
  const ascii = (offset: number, text: string) =>
    b.toString('latin1', offset, offset + text.length) === text
  if (kind === 'image') {
    if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
    if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp'
    if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif'
    if (ascii(4, 'ftypavif') || ascii(4, 'ftypavis')) return 'image/avif'
  } else {
    if (ascii(4, 'ftyp'))
      return kind === 'audio' ? 'audio/mp4' : ascii(8, 'qt  ') ? 'video/quicktime' : 'video/mp4'
    if (b.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) && b.includes(Buffer.from('webm')))
      return kind + '/webm'
    if (ascii(0, 'OggS')) return kind + '/ogg'
    if (kind === 'audio') {
      if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav'
      if (ascii(0, 'fLaC')) return 'audio/flac'
      if (b[0] === 0xff && ((b[1] ?? 0) & 0xf6) === 0xf0) return 'audio/aac'
      if (ascii(0, 'ID3') || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg'
    }
  }
  throw new Error('文件内容与选定的媒体类型不符，或暂不支持此容器格式。')
}

export async function validateFile(
  path: string,
  kind: RemoteMedia['kind'],
  maxSize: number,
  receipt?: { size: number; sha256: string } | void,
) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.size === 0 ||
      stat.size > maxSize ||
      (receipt && receipt.size !== stat.size)
    )
      throw new Error('素材文件大小异常或超出上传上限。')
    const header = Buffer.alloc(512)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    const mime = containerMime(header.subarray(0, bytesRead), kind)
    if (receipt) {
      const hash = createHash('sha256')
      for await (const chunk of file.createReadStream({ autoClose: false, start: 0 }))
        hash.update(chunk)
      if (hash.digest('hex') !== receipt.sha256) throw new Error('素材校验和与下载回执不一致。')
    }
    const probe = kind === 'image' ? await probeImage(path) : await probeMedia(path)
    if (
      (kind === 'image' && (!probe.width || !probe.height)) ||
      (kind === 'video' && !probe.hasVideo) ||
      (kind === 'audio' && (!probe.hasAudio || probe.hasVideo))
    )
      throw new Error('未找到所选类型的有效媒体内容。')
    return mime
  } finally {
    await file.close()
  }
}

export async function localSource(
  assets: AssetStore,
  owner: string,
  id: string,
  dir: string,
  maxSize: number,
  expected?: RemoteMedia['kind'],
) {
  const local = await assets.verifyOriginal(owner, id)
  if (local.kind === 'file' || (expected && local.kind !== expected))
    throw new Error('请选择相同类型的图片、音频或视频。')
  const path = assets.originalPath(local.id)
  const mime = await validateFile(path, local.kind, maxSize)
  const extension =
    mime === 'audio/mp4'
      ? 'm4a'
      : mime.split('/')[1]!.replace('mpeg', 'mp3').replace('quicktime', 'mov')
  const source = join(dir, 'source.' + extension)
  await copyFile(path, source, constants.COPYFILE_EXCL)
  return { path: source, kind: local.kind, title: local.name }
}

export function uploadLimit(provider: ExternalMediaProvider, max: number) {
  return Math.min(max, provider.uploadLimit ?? max)
}

export async function ingestMedia(
  assets: AssetStore,
  owner: string,
  file: string,
  mime: string,
  media: RemoteMedia,
) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const asset = await assets.ingest(owner, fd.createReadStream({ autoClose: false }), {
      mime,
      name: media.title || '画布素材',
    })
    if (asset.kind !== media.kind) throw new Error('已有素材与所选媒体类型不一致。')
    return asset
  } finally {
    await fd.close()
  }
}
