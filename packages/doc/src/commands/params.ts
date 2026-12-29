import * as Y from 'yjs'
import { type PleinDoc } from '../doc'
import { bindOverlayInstances } from '../domain/sequence-instances'
import { sequenceSnapshot } from '../sequence-snapshot'
import { write } from './write'

// ── 参数与文本 ────────────────────────────────────────

export function setParams(doc: PleinDoc, id: string, params: Record<string, unknown>) {
  write(doc, () => {
    const m = doc.mutable(id)
    if (!m) return
    let p = m.get('params')
    if (!(p instanceof Y.Map)) {
      p = new Y.Map<unknown>()
      m.set('params', p)
    }
    const pm = p as Y.Map<unknown>
    if (
      m.get('nodeType') === 'plein/sequence' &&
      (params.instanceVersion ?? pm.get('instanceVersion')) === 2 &&
      ('clips' in params || 'overlays' in params)
    ) {
      const overlays = 'overlays' in params ? params.overlays : pm.get('overlays')
      const clips = 'overlays' in params && 'clips' in params ? params.clips : pm.get('clips')
      const bound = bindOverlayInstances(overlays, clips)
      if (bound !== overlays) params = { ...params, overlays: bound }
    }
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined) pm.delete(k)
      else if (m.get('nodeType') === 'plein/sequence') pm.set(k, sequenceSnapshot(v))
      // 动态合成的结构化编辑按条目存进嵌套 Y.Map，局部改动不会重写整份参数
      else if (k === 'overrides' && v && typeof v === 'object' && !Array.isArray(v)) {
        const old = pm.get(k)
        if (old instanceof Y.Map) {
          const entries = v as Record<string, unknown>
          for (const key of [...old.keys()]) if (!(key in entries)) old.delete(key)
          for (const [key, value] of Object.entries(entries))
            if (old.get(key) !== value) old.set(key, value)
        } else pm.set(k, new Y.Map(Object.entries(v)))
      } else pm.set(k, v)
    }
  })
}

export function setParam(doc: PleinDoc, id: string, key: string, value: unknown) {
  setParams(doc, id, { [key]: value })
}

/** 稀疏字典按条目合并；独立编辑不会整对象覆盖，事务仍由本地撤销管理。 */
export function setParamEntry(
  doc: PleinDoc,
  id: string,
  key: string,
  entry: string,
  value: unknown,
) {
  write(doc, () => {
    const m = doc.mutable(id)
    if (!m) return
    let params = m.get('params')
    if (!(params instanceof Y.Map)) {
      params = new Y.Map<unknown>()
      m.set('params', params)
    }
    const pm = params as Y.Map<unknown>
    let dictionary = pm.get(key)
    if (!(dictionary instanceof Y.Map)) {
      const previous =
        dictionary && typeof dictionary === 'object' && !Array.isArray(dictionary)
          ? Object.entries(dictionary as Record<string, unknown>)
          : []
      dictionary = new Y.Map<unknown>(previous)
      pm.set(key, dictionary)
    }
    const map = dictionary as Y.Map<unknown>
    if (value === undefined) map.delete(entry)
    else if (map.get(entry) !== value) map.set(entry, value)
  })
}

/** 整体替换文本；编辑器应直接绑定 doc.getText(id) 做增量编辑 */
export function setText(doc: PleinDoc, id: string, text: string) {
  write(doc, () => {
    const m = doc.mutable(id)
    if (!m) return
    let t = m.get('text')
    if (!(t instanceof Y.Text)) {
      t = new Y.Text()
      m.set('text', t)
    }
    const yt = t as Y.Text
    if (yt.toString() === text) return
    yt.delete(0, yt.length)
    yt.insert(0, text)
  })
}
