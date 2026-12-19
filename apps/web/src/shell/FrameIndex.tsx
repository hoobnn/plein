import type { Engine } from '@plein/canvas-core'
import { useMemo } from 'react'
import { useDocVersion, useSelectionVersion } from '../canvas/hooks'
import { outlineTitle } from '../canvas/outline'
import { useCatalog } from '../stores/catalog'
import { Button } from '../ui/Button'
import { EmptyState } from '../ui/EmptyState'
import { Icon } from '../ui/icons'
import { shortcut } from '../ui/keys'

export interface FrameIndexEntry {
  id: string
  title: string
  depth: number
  /** 分组内的非分组元素数量，帮助用户判断跳转目标。 */
  elementCount: number
}

function descendants(engine: Engine, id: string) {
  let count = 0
  const visit = (parentId: string) => {
    for (const child of engine.scene.children(parentId)) {
      const element = engine.scene.get(child)
      if (!element) continue
      if (element.kind === 'frame') visit(child)
      else count++
    }
  }
  visit(id)
  return count
}

/** 按画布层级生成可导航的分组索引，顺序与图层树保持一致。 */
export function frameIndexEntries(
  engine: Engine,
  catalog: ReturnType<typeof useCatalog.getState>['catalog'],
) {
  const entries: FrameIndexEntry[] = []
  const visit = (parentId: string | null, depth: number) => {
    for (const id of [...engine.scene.children(parentId)].reverse()) {
      const element = engine.scene.get(id)
      if (!element) continue
      if (element.kind !== 'frame') continue
      entries.push({
        id,
        title: outlineTitle(element, catalog),
        depth,
        elementCount: descendants(engine, id),
      })
      visit(id, depth + 1)
    }
  }
  visit(null, 0)
  return entries
}

/** 画布中的分组导航内容。分组仍是轻量容器，不改变文档模型或生成流程。 */
export function FrameIndex({ engine, onNavigate }: { engine: Engine; onNavigate(): void }) {
  const catalog = useCatalog((s) => s.catalog)
  const docVersion = useDocVersion(engine.doc)
  const selectionVersion = useSelectionVersion(engine)
  const entries = useMemo(
    () => frameIndexEntries(engine, catalog),
    // 版本号来自文档与选区事件，只用于让索引反映协作修改和当前定位状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine, catalog, docVersion, selectionVersion],
  )

  const go = (id: string) => {
    engine.selection.set([id])
    engine.zoomToFit([id])
    onNavigate()
  }
  const all = () => {
    engine.selection.clear()
    engine.zoomToFit()
    onNavigate()
  }

  return (
    <>
      <div className="flex items-center justify-between gap-3 border-b border-line pb-2">
        <div>
          <div className="font-medium">分组导航</div>
          <div className="text-xs text-ink-subtle">按场景快速回到画布中的一组内容</div>
        </div>
        <span className="ui-badge">{entries.length}</span>
      </div>
      <Button variant="menu" className="justify-start gap-2" onClick={all}>
        <Icon name="map" size={14} />
        <span className="flex-1 text-left">全部画布</span>
        <span className="text-xs text-ink-subtle">适应视图</span>
      </Button>
      {entries.length ? (
        <div className="flex flex-col gap-1" role="list" aria-label="分组列表">
          {entries.map((entry) => {
            const selected = engine.selection.has(entry.id)
            return (
              <div key={entry.id} role="listitem">
                <button
                  type="button"
                  aria-current={selected ? 'location' : undefined}
                  className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-ink transition-colors hover:bg-hover focus-visible:bg-hover"
                  style={{
                    paddingLeft: `calc(${entry.depth} * var(--spacing-group) + var(--spacing-related))`,
                  }}
                  onClick={() => go(entry.id)}
                >
                  <Icon name="folder" size={14} />
                  <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                  <span className="flex-none text-xs tabular-nums text-ink-subtle">
                    {entry.elementCount}
                  </span>
                </button>
              </div>
            )
          })}
        </div>
      ) : (
        <EmptyState
          compact
          icon="folder"
          title="还没有分组"
          hint={`选中一个或多个元素后按 ${shortcut('mod+g')}，可把它们整理成可导航的场景。`}
        />
      )}
    </>
  )
}
