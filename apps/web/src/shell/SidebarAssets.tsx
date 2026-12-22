import type { Engine } from '@plein/canvas-core'
import { LIBRARY_KINDS } from '@plein/nodes'
import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useDocVersion } from '../canvas/hooks'
import { coverOf, findPlacedCard, placeInputOf } from '../features/library/canvas'
import { useLibrary } from '../features/library/store'
import { Button } from '../ui/Button'
import { Icon } from '../ui/icons'
import { KIND_ICONS } from '../features/library/LibraryAdd'
import { EmptyState } from '../ui/EmptyState'
import { LibraryReadStatus } from '../features/library/LibraryReadStatus'
import { useLibraryPlacement } from '../features/library/useLibraryPlacement'
export function AssetCount() {
  const { items, projectId, loaded, loading, error } = useLibrary(
    useShallow((s) => ({
      items: s.items,
      projectId: s.projectId,
      loaded: s.loaded,
      loading: s.loading,
      error: s.error,
    })),
  )
  const n = items.filter((item) => projectId && item.projectId === projectId).length
  // 读取中如实说明；失败时首次与刷新分开：已有列表保留计数并说明未更新
  const label = loading
    ? '正在读取资产库…'
    : error
      ? loaded
        ? `共 ${n} 项 · 未更新`
        : '资产库未读取'
      : `共 ${n} 项资产`
  return <span className="text-xs text-ink-subtle tabular-nums">{label}</span>
}

// ── 资产页签：本项目的资产库条目 ─────────────────────

export function Assets({ engine }: { engine: Engine | null }) {
  const placement = useLibraryPlacement(engine)
  const { items, loaded, loading, error, load, projectId, show } = useLibrary(
    useShallow((s) => ({
      items: s.items,
      loaded: s.loaded,
      loading: s.loading,
      error: s.error,
      load: s.load,
      projectId: s.projectId,
      show: s.show,
    })),
  )
  const version = useDocVersion(engine?.doc)
  const canPlace = !!engine && !engine.doc.readOnly
  const mine = items.filter((i) => projectId && i.projectId === projectId)
  const groups = LIBRARY_KINDS.map((k) => ({
    kind: k,
    items: mine.filter((i) => i.kind === k.id),
  })).filter((g) => g.items.length)

  // oxlint-disable react-hooks/exhaustive-deps -- version 变化即文档变化
  const placed = useMemo(
    () => new Set(engine ? mine.filter((i) => findPlacedCard(engine, i.id)).map((i) => i.id) : []),
    [engine, version, mine.map((i) => i.id).join()],
  )
  // oxlint-enable react-hooks/exhaustive-deps

  return (
    <>
      <div className="ui-scrollbar min-h-0 flex-1 overflow-y-auto px-(--panel-pad-sm) py-2">
        <LibraryReadStatus loaded={loaded} loading={loading} error={error} load={load} />
        {placement.error && (
          <p role="alert" className="mb-3 rounded-lg bg-danger/5 px-3 py-2 text-xs text-danger">
            {placement.error}。点击条目重试。
          </p>
        )}
        {groups.map((g) => (
          <section key={g.kind.id} className="pb-2">
            <h3 className="flex h-7 items-center gap-2 px-tight text-xs font-medium text-ink-subtle">
              <Icon name={KIND_ICONS[g.kind.id]} size={14} />
              <span className="flex-1">{g.kind.title}</span>
              <span className="tabular-nums">{g.items.length}</span>
            </h3>
            {g.items.map((item) => {
              const cover = coverOf(item)
              const on = placed.has(item.id)
              const input = placeInputOf(item)
              const busy = !!input && placement.isPlacing(input)
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={!canPlace || busy}
                  onClick={() => input && void placement.place(input)}
                  title={on ? '已在画布上，点击选中' : '添加到画布'}
                  className="plein-layer group w-full text-left"
                >
                  <span className="plein-layer-thumb">
                    {cover ? (
                      <img
                        src={cover}
                        alt=""
                        loading="lazy"
                        draggable={false}
                        className="size-full object-cover"
                      />
                    ) : (
                      <Icon name={KIND_ICONS[g.kind.id]} size={14} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
                  {busy ? (
                    <span role="status" className="px-1 text-2xs text-ink-subtle">
                      正在放入…
                    </span>
                  ) : on ? (
                    <span className="px-1 text-2xs text-ink-subtle">已在画布</span>
                  ) : (
                    <span className="plein-layer-action">
                      <Icon name="plus" size={14} />
                    </span>
                  )}
                </button>
              )
            })}
          </section>
        ))}
        {loaded && !loading && !error && !groups.length && (
          <EmptyState
            compact
            icon="library"
            title="本项目还没有资产"
            hint="角色、场景、道具存入资产库后会列在这里"
          />
        )}
      </div>
      <div className="flex-none px-(--panel-pad-sm) pb-2">
        <Button onClick={() => show('character')} size="sm" className="w-full gap-tight">
          <Icon name="library" size={14} />
          打开资产库
        </Button>
      </div>
    </>
  )
}
