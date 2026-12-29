import { randomUUID } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import {
  BUILTIN_PRESETS,
  builtinPreset,
  bundleDesign,
  creativePresets,
  type CreativePreset,
  cameraPhrase,
  CAMERA_PARTS,
  type PresetContent,
} from '@plein/nodes'
import type { PresetChange } from '@plein/protocol'
import type { Conn, DB } from '../storage/db'
import { presetImage } from '../assets/store'
import { presetEdits } from '../storage/schema'

export function listPresetEdits(db: Conn, ownerId: string): CreativePreset[] {
  return db
    .select()
    .from(presetEdits)
    .where(eq(presetEdits.owner_id, ownerId))
    .orderBy(desc(presetEdits.updated_at))
    .all()
    .map(({ id, revision, content }) => ({
      ...(JSON.parse(content) as PresetContent),
      id,
      revision,
    }))
}

export class PresetError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'invalid',
    message: string,
  ) {
    super(message)
  }
}

const normalize = (s: string) => s.normalize('NFKC').toLowerCase()

/** 内置名称保留给原条目，保证改名后仍能随时还原。 */
function checkName(edits: CreativePreset[], id: string, content: PresetContent) {
  const name = normalize(content.title)
  if (
    [...BUILTIN_PRESETS, ...edits].some(
      (p) => p.id !== id && p.kind === content.kind && normalize(p.title) === name,
    )
  )
    throw new PresetError('invalid', '这类预设已有同名条目，请换个名称')
  const camera = (p: PresetContent) => CAMERA_PARTS.some((part) => part.key === p.kind)
  if (camera(content)) {
    // 几个选项写入同一字段。完整分句不能互相包含，恢复默认后也应能重新识别。
    const phrase = cameraPhrase(content.template)
    if (phrase === '，，') throw new PresetError('invalid', '请填写具体的摄影描述')
    const ambiguous = [...BUILTIN_PRESETS, ...edits].some((p) => {
      if (p.id === id || !camera(p)) return false
      const other = cameraPhrase(p.template)
      return other.includes(phrase) || phrase.includes(other)
    })
    if (ambiguous) throw new PresetError('invalid', '与已有摄影机选项的描述重叠，请改用独立的描述')
  }
}

/** 基于账号与版本写入一项，不用某个窗口的旧列表覆盖其余项。 */
export function changePreset(db: DB, ownerId: string, change: PresetChange) {
  return db.transaction((tx) => {
    const edits = listPresetEdits(tx, ownerId)
    const id = change.action === 'create' ? 'personal/p-' + randomUUID() : change.id
    const old = edits.find((p) => p.id === id) ?? builtinPreset(id)
    if (change.action !== 'create') {
      if (!old) throw new PresetError('not_found', '预设已删除')
      if ((old.revision ?? null) !== change.revision)
        throw new PresetError('conflict', '这条预设已在其他窗口修改，请重新打开后再编辑')
    }
    if (change.action === 'remove') {
      if (!builtinPreset(id)) {
        const used = edits.find((p) => p.bundle && Object.values(p.bundle.picks).includes(id))
        if (used) throw new PresetError('invalid', '请先从组合「' + used.title + '」移除这条预设')
      }
      tx.delete(presetEdits)
        .where(and(eq(presetEdits.owner_id, ownerId), eq(presetEdits.id, id)))
        .run()
    } else {
      if (old && old.kind !== change.content.kind)
        throw new PresetError('invalid', '不能更改已有预设的类别')
      checkName(edits, id, change.content)
      if (change.content.bundle) {
        try {
          bundleDesign({ ...change.content, id }, creativePresets(edits))
        } catch {
          throw new PresetError('invalid', '组合中有不可用或类别不符的预设，请重新选择')
        }
      }
      // 不能传入任意素材编号来绑定预设。和版本检查、写入在同一事务中确认归属。
      for (const image of change.content.images ?? []) {
        if (!presetImage(tx, ownerId, image))
          throw new PresetError('invalid', '预设参考图不可用，请在当前预设里重新上传')
      }
      const values = {
        updated_at: Date.now(),
        revision: randomUUID(),
        content: JSON.stringify(change.content),
      }
      tx.insert(presetEdits)
        .values({ owner_id: ownerId, id, ...values })
        .onConflictDoUpdate({ target: [presetEdits.owner_id, presetEdits.id], set: values })
        .run()
    }
    return id
  })
}
