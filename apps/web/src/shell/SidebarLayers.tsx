import { composingKey } from '@plein/canvas-core/keyboard'
import type { Engine } from '@plein/canvas-core'
import { type CanvasElement } from '@plein/doc'
import { libraryKindOfNode } from '@plein/nodes'
import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'
import { assetUrls } from '../api/client'
import { mediaOf } from '../canvas/grid'
import { useDocVersion, useSelectionVersion } from '../canvas/hooks'
import {
  OUTLINE_TYPES,
  type OutlineType,
  elementIcon,
  outlineTitle,
  outlineType,
} from '../canvas/outline'
import { useCanvas } from '../stores/canvas'
import { useCatalog } from '../stores/catalog'
import { Button } from '../ui/Button'
import { Icon } from '../ui/icons'
import { InlineTitle } from '../ui/InlineTitle'
import { MenuSelect } from '../ui/MenuSelect'
import { KIND_ICONS } from '../features/library/LibraryAdd'
import { EmptyState } from '../ui/EmptyState'
import { saveElementName } from '../canvas/rename'
type TypeFilter = OutlineType | 'all'
type TreeNavigationKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End'
const TYPE_FILTERS: Array<{ value: TypeFilter; label: string }> = [
  { value: 'all', label: '全部类型' },
  ...OUTLINE_TYPES.map((t) => ({ value: t.type, label: t.label })),
]

export function ElementCount({ engine }: { engine: Engine }) {
  const version = useDocVersion(engine.doc)
  // oxlint-disable react-hooks/exhaustive-deps -- version 变化即文档变化
  const n = useMemo(
    () => [...engine.doc.elements()].filter((el) => el.kind !== 'frame').length,
    [engine, version],
  )
  // oxlint-enable react-hooks/exhaustive-deps
  return <span className="text-xs text-ink-subtle tabular-nums">共 {n} 个元素</span>
}

/** 元素中心是否落在没被侧栏等浮层挡住的视口里 */
function inView(engine: Engine, r: { x: number; y: number; w: number; h: number }) {
  const { camera } = engine
  const p = camera.worldToScreen(r.x + r.w / 2, r.y + r.h / 2)
  const { left, top, right, bottom } = camera.insets
  return p.x >= left && p.x <= camera.width - right && p.y >= top && p.y <= camera.height - bottom
}

interface Row {
  el: CanvasElement
  depth: number
  title: string
  type: OutlineType
  /** 分组里有子元素（与是否展开无关） */
  parent: boolean
}

// ── 画布页签：图层树 ─────────────────────────────────

/** 还没量到真实行高时的估值；实际行高由 .plein-layer 决定，渲染后量出 */
const ROW_HEIGHT = 44
/** 超过这么多行才只渲染可视区附近的行；行数少时整棵树都在 DOM 里 */
const WINDOW_FROM = 200
/** 可视区上下各多渲染几行，滚动和方向键移动时不露白 */
const WINDOW_OVERSCAN = 10

/** 可视区覆盖的行号范围；行数少时返回 null，表示全部渲染 */
function useRowWindow(ref: RefObject<HTMLDivElement | null>, count: number) {
  const windowed = count > WINDOW_FROM
  const [view, setView] = useState({ top: 0, rows: 40, height: ROW_HEIGHT })
  useLayoutEffect(() => {
    const node = ref.current
    if (!windowed || !node) return
    const read = () => {
      const height =
        node.querySelector<HTMLElement>('[role="treeitem"]')?.offsetHeight || ROW_HEIGHT
      const top = Math.floor(node.scrollTop / height)
      // 还没有布局时保留初值，先渲染开头一屏
      const rows = Math.ceil(node.clientHeight / height) || 40
      setView((prev) =>
        prev.top === top && prev.rows === rows && prev.height === height
          ? prev
          : { top, rows, height },
      )
    }
    read()
    node.addEventListener('scroll', read, { passive: true })
    const resize = new ResizeObserver(read)
    resize.observe(node)
    return () => {
      node.removeEventListener('scroll', read)
      resize.disconnect()
    }
  }, [ref, windowed])
  if (!windowed) return null
  return {
    height: view.height,
    start: Math.max(0, Math.min(view.top, count - view.rows) - WINDOW_OVERSCAN),
    end: Math.min(count, view.top + view.rows + WINDOW_OVERSCAN + 1),
  }
}

const FILTERED_GROUP_HINT = '筛选时分组保持展开，清除筛选后可折叠'

export function Layers({ engine }: { engine: Engine }) {
  const catalog = useCatalog((s) => s.catalog)
  const version = useDocVersion(engine.doc)
  const selVersion = useSelectionVersion(engine)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [type, setType] = useState<TypeFilter>('all')
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [renaming, setRenaming] = useState<string | null>(null)
  const renameTarget = useRef<{ id: string; element: unknown } | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  const searchButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const typeHintId = useId()
  const pendingRenameFocus = useRef<{ id: string; version?: number } | null>(null)
  const restoreSearchFocus = useRef(false)
  useEffect(() => {
    if (!searching && restoreSearchFocus.current) {
      restoreSearchFocus.current = false
      searchButton.current?.focus()
    }
  }, [searching])
  const closeSearch = () => {
    restoreSearchFocus.current = true
    setQuery('')
    setSearching(false)
  }
  // 第一次 Esc 只清空查询（输入了半天别一按就全丢），清空后再按才收起搜索。
  const searchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation()
    if (composingKey(e.nativeEvent)) return
    if (e.key !== 'Escape') return
    e.preventDefault()
    if (query) setQuery('')
    else closeSearch()
  }
  const listRef = useRef<HTMLDivElement>(null)
  const activeRow = useRef<{ element: HTMLElement; index: number } | null>(null)
  const prevRows = useRef<{ catalog: typeof catalog; rows: Map<string, Row> }>({
    catalog,
    rows: new Map(),
  })
  const q = query.trim().toLowerCase()
  const filtering = !!q || type !== 'all'
  const typeLabel = TYPE_FILTERS.find((option) => option.value === type)?.label ?? '其他'

  // oxlint-disable react-hooks/exhaustive-deps -- version 变化即文档变化
  const { rows, frames } = useMemo(() => {
    const frames: string[] = []
    const next = new Map<string, Row>()
    const known = prevRows.current.catalog === catalog ? prevRows.current.rows : null
    const visit = (parentId: string | null, depth: number): Row[] => {
      const out: Row[] = []
      // 绘制顺序从下到上，列表里最上层的排在前面
      for (const id of [...engine.scene.children(parentId)].reverse()) {
        const el = engine.doc.get(id)
        if (!el) continue
        // 元素快照没换就沿用上次算好的标题和类型，几千个元素里改一个字时只重算那一个
        const prev = known?.get(id)
        const same = prev?.el === el
        const title = same ? prev.title : outlineTitle(el, catalog)
        const t = same ? prev.type : outlineType(el)
        const self = (type === 'all' || t === type) && (!q || title.toLowerCase().includes(q))
        const kids = el.kind === 'frame' ? visit(id, depth + 1) : []
        if (el.kind === 'frame') frames.push(id)
        if (!self && !kids.length) continue
        const parent = engine.scene.children(id).length > 0
        // 没变的行沿用上次的对象，memo 过的行组件就不会重渲染
        const row =
          same && prev.depth === depth && prev.parent === parent
            ? prev
            : { el, depth, title, type: t, parent }
        next.set(id, row)
        out.push(row)
        // 筛选时一律展开，免得命中的元素藏在折叠的分组里
        if (filtering || !collapsed.has(id)) out.push(...kids)
      }
      return out
    }
    const rows = visit(null, 0)
    prevRows.current = { catalog, rows: next }
    return { rows, frames }
  }, [engine, catalog, version, q, type, collapsed, filtering])
  // oxlint-enable react-hooks/exhaustive-deps
  const nested = rows.some((r) => r.parent)
  const tabStop =
    rows.find((row) => row.el.id === focused)?.el.id ??
    rows.find((row) => engine.selection.has(row.el.id))?.el.id ??
    rows[0]?.el.id
  const range = useRowWindow(listRef, rows.length)
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  /** 窗口化时的行高；全部渲染时为空 */
  const rowHeight = range?.height
  const findRow = (id: string) =>
    listRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)
  /** 把一行滚进可视区；窗口化时目标行可能还没渲染，按行号算位置 */
  const reveal = useCallback(
    (id: string) => {
      const list = listRef.current
      if (!list) return
      if (rowHeight === undefined) {
        list.querySelector(`[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' })
        return
      }
      const index = rowsRef.current.findIndex((row) => row.el.id === id)
      if (index < 0) return
      const top = index * rowHeight
      if (top < list.scrollTop) list.scrollTop = top
      else if (top + rowHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = top + rowHeight - list.clientHeight
    },
    [rowHeight],
  )
  /**
   * 聚焦一行并滚进可视区；还没渲染的行先成为 Tab 停留点（总会渲染）再聚焦。
   * 按键里同步渲染，连续按方向键时每一下都从新的焦点行算起；effect 里不能同步渲染，等下一帧。
   */
  const focusRow = (id: string, sync = false) => {
    if (!findRow(id)) {
      if (sync) flushSync(() => setFocused(id))
      else {
        setFocused(id)
        requestAnimationFrame(() => findRow(id)?.focus({ preventScroll: true }))
      }
    }
    findRow(id)?.focus({ preventScroll: true })
    reveal(id)
  }
  useLayoutEffect(() => {
    const previous = activeRow.current
    if (!previous || previous.element.isConnected || document.activeElement !== document.body)
      return
    activeRow.current = null
    const next = rows[Math.min(previous.index, rows.length - 1)]
    if (next) focusRow(next.el.id)
    else (searchInput.current ?? searchButton.current)?.focus({ preventScroll: true })
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- 只在行变化后检查焦点是否丢失
  }, [rows])
  useEffect(() => {
    if (!renaming) return
    const target = renameTarget.current
    if (target?.id === renaming && target.element === engine.doc.elementMaps.get(renaming)) return
    const row = listRef.current?.querySelector(`[data-id="${CSS.escape(renaming)}"]`)
    if (row?.contains(document.activeElement)) {
      activeRow.current = null
      pendingRenameFocus.current = { id: renaming }
    }
    renameTarget.current = null
    setRenaming(null)
    if (engine.doc.has(renaming)) useCanvas.getState().notify('元素已替换，名称未保存，请重新编辑')
  }, [engine, version, renaming])
  useLayoutEffect(() => {
    const pending = pendingRenameFocus.current
    if (!pending || renaming === pending.id || pending.version === version) return
    pendingRenameFocus.current = null
    if (document.activeElement !== document.body) return
    if (rows.some((row) => row.el.id === pending.id)) focusRow(pending.id)
    else (searchInput.current ?? searchButton.current)?.focus({ preventScroll: true })
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- 重命名结束后只归还一次焦点
  }, [rows, version, renaming])

  // 在画布上选中时：展开所在分组，并把它滚进可视范围
  // oxlint-disable react-hooks/exhaustive-deps -- selVersion 变化即选中变化
  useEffect(() => {
    const ids = engine.selection.values()
    if (!ids.length) return
    const ancestors = new Set<string>()
    for (const id of ids)
      for (let p = engine.scene.parent(id); p; p = engine.scene.parent(p)) ancestors.add(p)
    if ([...ancestors].some((id) => collapsed.has(id)))
      setCollapsed((c) => new Set([...c].filter((id) => !ancestors.has(id))))
    const frame = requestAnimationFrame(() => reveal(ids[0]!))
    return () => cancelAnimationFrame(frame)
  }, [engine, selVersion, reveal])
  // oxlint-enable react-hooks/exhaustive-deps

  const toggleFolder = (id: string) => {
    if (filtering) return
    setCollapsed((c) => {
      const next = new Set(c)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const allCollapsed = frames.length > 0 && frames.every((id) => collapsed.has(id))

  const pick = (id: string, e: React.MouseEvent | React.KeyboardEvent) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey) engine.selection.toggle(id)
    else engine.selection.set([id])
    // 不在可见区域（含被侧栏挡住）才移动镜头，保持当前缩放
    const r = engine.scene.rect(id)
    if (r && !inView(engine, r)) engine.camera.centerOn(r.x + r.w / 2, r.y + r.h / 2)
  }
  const locate = (id: string) => {
    engine.selection.set([id])
    engine.zoomToFit([id])
  }
  const navigate = (id: string, key: TreeNavigationKey) => {
    const index = rows.findIndex((row) => row.el.id === id)
    const row = rows[index]
    if (!row) return
    if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End') {
      const target =
        key === 'Home'
          ? 0
          : key === 'End'
            ? rows.length - 1
            : Math.max(0, Math.min(rows.length - 1, index + (key === 'ArrowDown' ? 1 : -1)))
      focusRow(rows[target]!.el.id, true)
    } else if (key === 'ArrowLeft') {
      if (row.el.kind === 'frame' && row.parent && !filtering && !collapsed.has(id)) {
        toggleFolder(id)
        focusRow(id, true)
      } else {
        const parent = engine.scene.parent(id)
        if (parent && rows.some((row) => row.el.id === parent)) focusRow(parent, true)
      }
    } else if (row.el.kind === 'frame' && row.parent) {
      if (!filtering && collapsed.has(id)) {
        toggleFolder(id)
        focusRow(id, true)
      } else if (rows[index + 1] && rows[index + 1]!.depth > row.depth) {
        focusRow(rows[index + 1]!.el.id, true)
      }
    }
  }
  const rename = (id: string, name: string | null, expected: string) => {
    if (renaming !== id) return
    const finish = (changed = false) => {
      const row = listRef.current?.querySelector(`[data-id="${CSS.escape(id)}"]`)
      if (row?.contains(document.activeElement)) {
        activeRow.current = null
        pendingRenameFocus.current = { id, ...(changed ? { version } : {}) }
      }
      renameTarget.current = null
      setRenaming(null)
    }
    const target = renameTarget.current
    if (name !== null && (target?.id !== id || target.element !== engine.doc.elementMaps.get(id))) {
      finish()
      useCanvas.getState().notify('元素已替换，名称未保存，请重新编辑')
      return
    }
    const current = engine.doc.get(id)
    if (name !== null && current && name !== current.name) {
      if (engine.doc.readOnly) {
        finish()
        useCanvas.getState().notify('画布已变为只读，名称未保存')
        return
      }
      if ((current.name ?? outlineTitle(current, catalog)) !== expected) {
        if (name === expected) {
          finish()
          return
        }
        useCanvas.getState().notify('名称已在其他位置更新，已保留输入；请确认后再次保存')
        return { expected: current.name ?? outlineTitle(current, catalog) }
      }
      if (!saveElementName(engine, id, name)) return { expected }
      finish(true)
      return
    }
    finish()
  }
  // 行组件 memo 过：回调保持同一引用，选中变化时只重渲染选中状态变了的行
  const latest = useRef<LayerActions>(null!)
  latest.current = {
    pick,
    toggle: toggleFolder,
    locate,
    startRename: (id) => {
      if (engine.doc.readOnly) return
      const element = engine.doc.elementMaps.get(id)
      if (!element) return
      renameTarget.current = { id, element }
      setRenaming(id)
    },
    rename,
    focus: setFocused,
    navigate,
  }
  const actions = useMemo<LayerActions>(
    () => ({
      pick: (id, e) => latest.current.pick(id, e),
      toggle: (id) => latest.current.toggle(id),
      locate: (id) => latest.current.locate(id),
      startRename: (id) => latest.current.startRename(id),
      rename: (id, name, expected) => latest.current.rename(id, name, expected),
      focus: (id) => latest.current.focus(id),
      navigate: (id, key) => latest.current.navigate(id, key),
    }),
    [],
  )

  const renderRow = (r: Row, index?: number) => (
    <LayerRow
      key={r.el.id}
      row={r}
      index={index}
      top={index === undefined || !range ? undefined : index * range.height}
      total={rows.length}
      caret={nested}
      selected={engine.selection.has(r.el.id)}
      tabStop={r.el.id === tabStop}
      open={filtering || !collapsed.has(r.el.id)}
      filtering={filtering}
      renaming={renaming === r.el.id}
      actions={actions}
    />
  )

  return (
    <>
      <div className="flex flex-none items-center gap-1 px-(--panel-pad-sm) py-1">
        {searching ? (
          <div className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md bg-surface-2 px-2 text-ink-subtle">
            <Icon name="search" size={14} />
            <input
              ref={searchInput}
              // oxlint-disable-next-line jsx-a11y/no-autofocus -- 点了搜索就是要输入
              autoFocus
              value={query}
              placeholder="搜索名称"
              aria-label="搜索画布元素"
              aria-describedby={type !== 'all' ? typeHintId : undefined}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={searchKeyDown}
              className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-subtle"
            />
            <button
              type="button"
              aria-label="关闭搜索"
              onClick={closeSearch}
              className="flex text-ink-subtle hover:text-ink"
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        ) : (
          <>
            <Button
              ref={searchButton}
              aria-label="搜索"
              title="搜索"
              onClick={() => setSearching(true)}
              variant="quiet"
              size="sm"
              iconOnly
            >
              <Icon name="search" />
            </Button>
            <MenuSelect<TypeFilter>
              value={type}
              options={TYPE_FILTERS}
              onChange={setType}
              label="按类型筛选"
            />
            <span className="flex-1" />
            <Button
              disabled={filtering || !frames.length}
              aria-label={allCollapsed ? '展开全部分组' : '折叠全部分组'}
              title={
                filtering ? FILTERED_GROUP_HINT : allCollapsed ? '展开全部分组' : '折叠全部分组'
              }
              onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(frames))}
              variant="quiet"
              size="sm"
              iconOnly
            >
              <Icon name={allCollapsed ? 'expandAll' : 'collapseAll'} />
            </Button>
          </>
        )}
      </div>
      {searching && type !== 'all' && (
        <div className="flex flex-none px-(--panel-pad-sm) pb-2">
          <Button
            variant="secondary"
            size="sm"
            className="gap-tight"
            aria-label={`清除类型筛选：${typeLabel}`}
            onClick={() => {
              setType('all')
              searchInput.current?.focus()
            }}
          >
            <Icon name="filter" size={12} />
            <span id={typeHintId}>类型：{typeLabel}</span>
            <Icon name="x" size={12} />
          </Button>
        </div>
      )}
      <div
        ref={listRef}
        onFocusCapture={(event) => {
          const element = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]')
          if (element)
            activeRow.current = {
              element,
              index: rows.findIndex((row) => row.el.id === element.dataset.id),
            }
        }}
        onBlurCapture={(event) => {
          if (
            event.target.isConnected &&
            !(
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            )
          )
            activeRow.current = null
        }}
        role="tree"
        aria-label="画布元素"
        aria-multiselectable="true"
        className="ui-scrollbar min-h-0 flex-1 overflow-y-auto px-(--panel-pad-sm) pb-2"
      >
        {range ? (
          <div
            role="presentation"
            className="relative"
            style={{ height: rows.length * range.height }}
          >
            {rows.map((r, i) =>
              // Tab 停留点和正在改名的行滚出可视区也保留，键盘焦点和输入不会丢
              (i >= range.start && i < range.end) || r.el.id === tabStop || r.el.id === renaming
                ? renderRow(r, i)
                : null,
            )}
          </div>
        ) : (
          rows.map((r) => renderRow(r))
        )}
        {!rows.length && (
          <EmptyState
            compact
            icon={filtering ? 'filter' : 'layers'}
            title={filtering ? '没有符合条件的元素' : '画布上还没有元素'}
          />
        )}
      </div>
    </>
  )
}

interface LayerActions {
  pick(id: string, e: React.MouseEvent | React.KeyboardEvent): void
  toggle(id: string): void
  locate(id: string): void
  startRename(id: string): void
  rename(id: string, name: string | null, expected: string): { expected: string } | void
  focus(id: string): void
  navigate(id: string, key: TreeNavigationKey): void
}

const LayerRow = memo(function LayerRow({
  row: { el, depth, title, type, parent },
  index,
  top,
  total,
  caret,
  selected,
  tabStop,
  open,
  filtering,
  renaming,
  actions,
}: {
  row: Row
  /** 窗口化时的行号，按它绝对定位；全部渲染时不传，走正常文档流 */
  index?: number
  top?: number
  total: number
  /** 列表里有可展开的分组时才给每行留出箭头的位置，否则整列不缩进 */
  caret: boolean
  selected: boolean
  tabStop: boolean
  open: boolean
  filtering: boolean
  renaming: boolean
  actions: LayerActions
}) {
  const onPick = (e: React.MouseEvent | React.KeyboardEvent) => actions.pick(el.id, e)
  const onToggle = () => actions.toggle(el.id)
  const onLocate = () => actions.locate(el.id)
  const onRename = () => actions.startRename(el.id)
  const onRenamed = (name: string | null, expected: string) => actions.rename(el.id, name, expected)
  const running = el.run?.status === 'running' || el.run?.status === 'queued'
  const failed = el.run?.status === 'failed'
  return (
    <div
      role="treeitem"
      tabIndex={tabStop ? 0 : -1}
      data-id={el.id}
      aria-level={depth + 1}
      aria-selected={selected}
      aria-expanded={el.kind === 'frame' ? open : undefined}
      onClick={onPick}
      onDoubleClick={onRename}
      onFocus={() => actions.focus(el.id)}
      onKeyDown={(e) => {
        if (renaming) return
        if (composingKey(e.nativeEvent)) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        const key = e.key
        if (key === 'Tab') {
          e.stopPropagation()
          return
        }
        if ((key === 'Enter' || key === ' ') && e.target === e.currentTarget) {
          e.preventDefault()
          e.stopPropagation()
          onPick(e)
        } else if (key === 'F2') {
          e.preventDefault()
          e.stopPropagation()
          onRename()
        } else if (
          key === 'ArrowUp' ||
          key === 'ArrowDown' ||
          key === 'ArrowLeft' ||
          key === 'ArrowRight' ||
          key === 'Home' ||
          key === 'End'
        ) {
          if (e.altKey || e.metaKey || e.ctrlKey) return
          e.preventDefault()
          e.stopPropagation()
          actions.navigate(el.id, key)
        }
      }}
      // 只渲染了一部分行时，向读屏说明这一行在整棵树里的位置
      aria-setsize={index === undefined ? undefined : total}
      aria-posinset={index === undefined ? undefined : index + 1}
      style={{
        paddingLeft: `calc(var(--spacing-tight) + ${depth} * var(--spacing-block))`,
        ...(top === undefined ? {} : { position: 'absolute', top, left: 0, right: 0 }),
      }}
      className="plein-layer group"
    >
      {el.kind === 'frame' && parent ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={open ? '折叠' : '展开'}
          disabled={filtering}
          title={filtering ? FILTERED_GROUP_HINT : undefined}
          onClick={(e) => {
            e.stopPropagation()
            onToggle()
          }}
          className="plein-layer-caret"
        >
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={14} />
        </button>
      ) : (
        caret && <span className="-mr-tight w-5 flex-none" />
      )}
      <Thumb el={el} type={type} />
      {renaming ? (
        <InlineTitle
          value={el.name ?? title}
          label="元素名称"
          onDone={onRenamed}
          // 内边距与展示态文字一致（0）：进入编辑时文字不跳动，输入框底色与行内容对齐
          className="h-6 min-w-0 flex-1 rounded-sm text-sm"
        />
      ) : (
        <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
      )}
      {running && <span className="plein-layer-dot bg-accent" title="生成中" />}
      {failed && <span className="plein-layer-dot bg-danger" title="生成失败" />}
      {el.locked && (
        <span className="flex text-ink-subtle" title="已锁定">
          <Icon name="lock" size={12} />
        </span>
      )}
      {!renaming && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="定位到画布"
          title="定位到画布"
          onClick={(e) => {
            e.stopPropagation()
            onLocate()
          }}
          className="plein-layer-action"
        >
          <Icon name="locate" size={14} />
        </button>
      )}
    </div>
  )
})

function assetIcon(el: CanvasElement) {
  const kind = el.kind === 'node' ? libraryKindOfNode(el.nodeType) : undefined
  return kind && KIND_ICONS[kind.id]
}

function Thumb({ el, type }: { el: CanvasElement; type: OutlineType }) {
  const m = mediaOf(el)
  const localUrl = useCanvas((s) => s.localAssetUrls?.get(m?.assetId ?? ''))
  if (el.kind === 'frame')
    return (
      <span className="plein-layer-thumb plein-layer-folder">
        <Icon name="folder" size={16} />
      </span>
    )
  return (
    <span className="plein-layer-thumb">
      {m ? (
        <img
          src={
            localUrl ?? assetUrls.variant(m.assetId, m.kind === 'image' ? 'thumb-256' : 'poster')
          }
          alt=""
          loading="lazy"
          draggable={false}
          className="size-full object-cover"
        />
      ) : (
        // 设定卡按输出归在「图片」里，图标用资产类别的，和画布上卡片标题一致
        <Icon name={assetIcon(el) ?? elementIcon(el, type)} size={14} />
      )}
      {m?.kind === 'video' && (
        <span className="plein-layer-play">
          <Icon name="play" size={12} />
        </span>
      )}
    </span>
  )
}
