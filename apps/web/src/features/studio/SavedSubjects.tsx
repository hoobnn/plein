import type { Engine } from '@plein/canvas-core'
import type { LibraryItem } from '@plein/protocol'
import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { Input } from '../../ui/Input'
import { Segmented } from '../../ui/Segmented'
import { coverOf } from '../library/canvas'
import { useLibrary } from '../library/store'
import { SUBJECT_KINDS, type SubjectKind } from './model'

/** 读取资产库；进入页面就开始读，同名提示和选用列表共用 */
export function useSavedItems() {
  const library = useLibrary(
    useShallow((s) => ({
      items: s.items,
      loaded: s.loaded,
      error: s.error,
      projectId: s.projectId,
    })),
  )
  useEffect(() => {
    if (!useLibrary.getState().loaded) void useLibrary.getState().load()
  }, [])
  return library
}

/** 从资产库选主体：看图选，可以按类型和名称缩小范围。 */
export function SavedSubjects({
  engine,
  kind: only,
  first,
  onPick,
}: {
  engine: Engine
  /** 只列这一类 */
  kind?: SubjectKind
  /** 同名的排在最前 */
  first?: string
  onPick(item: LibraryItem): Promise<unknown>
}) {
  const { items, loaded, error, projectId } = useSavedItems()
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<SubjectKind>(only ?? 'character')
  const placed = new Set([...engine.doc.elements()].map((el) => el.params?.libraryId))
  const rank = (item: LibraryItem) =>
    Number(item.name.trim() === first) * 2 + Number(!!projectId && item.projectId === projectId)
  const word = query.trim().toLowerCase()
  const list = items
    .filter(
      (item) =>
        item.kind === kind &&
        (item.name.toLowerCase().includes(word) || item.description.toLowerCase().includes(word)),
    )
    .sort((a, b) => rank(b) - rank(a) || (b.usedAt ?? 0) - (a.usedAt ?? 0))
  const choose = async (item: LibraryItem) => {
    setBusy(true)
    try {
      await onPick(item)
    } catch (error) {
      useCanvas.getState().notify((error as Error).message)
    }
    setBusy(false)
  }
  return (
    <div className="flex flex-col gap-3 p-1">
      {!only && (
        <Segmented<SubjectKind>
          label="类型"
          layout="block"
          value={kind}
          onChange={setKind}
          options={SUBJECT_KINDS.map((item) => ({ value: item.kind, label: item.label }))}
        />
      )}
      <Input
        className="w-full"
        aria-label="搜索资产库"
        placeholder="搜索名称或外观"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {list.length ? (
        <div className="studio-saved">
          {list.map((item) => {
            const cover = coverOf(item)
            return (
              <button
                key={item.id}
                type="button"
                className="studio-subject"
                disabled={busy}
                title={item.description || item.name}
                onClick={() => void choose(item)}
              >
                <span className="studio-cover">
                  {cover ? <img loading="lazy" alt="" src={cover} /> : <Icon name="image" />}
                </span>
                <span className="block truncate px-1 pt-1 text-xs">{item.name}</span>
                {placed.has(item.id) && (
                  <span className="block px-1 text-xs text-ink-subtle">已在本片中</span>
                )}
              </button>
            )
          })}
        </div>
      ) : !loaded && error ? (
        <div className="flex items-center gap-2 p-3 text-sm" role="alert">
          <p className="min-w-0 flex-1 text-danger">读取资产库失败：{error}</p>
          <Button variant="secondary" size="sm" onClick={() => void useLibrary.getState().load()}>
            重试
          </Button>
        </div>
      ) : (
        <p className="p-3 text-sm text-ink-subtle">
          {!loaded
            ? '正在读取…'
            : word
              ? '没有匹配的内容'
              : `资产库中暂无${SUBJECT_KINDS.find((item) => item.kind === kind)!.label}。在主体的设定中点「保存到资产库」后，会显示在这里。`}
        </p>
      )}
    </div>
  )
}
