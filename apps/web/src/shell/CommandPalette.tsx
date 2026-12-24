import { composingKey } from '@plein/canvas-core/keyboard'
import { CapabilityError } from '@plein/capabilities'
import { type Engine, isEditableTarget } from '@plein/canvas-core'
import type { PluginCapabilityInfo } from '@plein/protocol'
import { useQuery } from '@tanstack/react-query'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, api } from '../api/client'
import { queryKeys } from '../api/query'
import { type LocalCapability, localCapabilities, localContext } from '../canvas/capabilities'
import { useAgent } from '../features/agent/store'
import { reopenWelcome } from '../features/onboarding/reopen'
import { useLibrary } from '../features/library/store'
import { goStage, type StudioTab } from '../features/studio/store'
import { switchMode, useCanvas } from '../stores/canvas'
import { useCatalog } from '../stores/catalog'
import { Icon, type IconName } from '../ui/icons'
import { shortcut } from '../ui/keys'
import { Mascot } from '../ui/Mascot'
import { Modal } from '../ui/Modal'
import { AnimatePresence } from '../ui/motion'

const ICONS: Record<string, IconName> = {
  duplicate_elements: 'copy',
  group_elements: 'group',
  ungroup: 'ungroup',
  arrange_elements: 'arrange',
  reorder_elements: 'layers',
  extract_cast: 'character',
  expand_storyboard: 'board',
}

/** 能力在面板里显示的部分：浏览器里跑的自带能力，或服务端跑的插件能力 */
type Command =
  | { kind: 'local'; cap: LocalCapability; input: Record<string, unknown> }
  | { kind: 'plugin'; cap: PluginCapabilityInfo }

/** 切换页面、调整视图和打开面板：只改界面，不动画布内容 */
interface Action {
  id: string
  group: '前往' | '视图' | '打开'
  title: string
  hint: string
  icon: IconName
  shortcut?: string
  /** 标题里没有、但用户可能会输入的说法 */
  words?: string
  run(): void
}

type Item =
  | { kind: 'cap'; command: Command }
  | { kind: 'action'; action: Action }
  | { kind: 'agent'; text: string }

const PAGES: Array<{ tab: StudioTab | 'flow'; title: string; hint: string; icon: IconName }> = [
  { tab: 'story', title: '故事', hint: '写想法和剧本，拆分镜头', icon: 'story' },
  { tab: 'subjects', title: '主体', hint: '角色、场景和道具', icon: 'character' },
  { tab: 'image', title: '画面', hint: '每个镜头的画面', icon: 'image' },
  { tab: 'video', title: '视频', hint: '每个镜头的视频', icon: 'video' },
  { tab: 'film', title: '成片', hint: '预览、剪辑和导出', icon: 'timeline' },
  { tab: 'flow', title: '画布', hint: '节点、连线和自由创作', icon: 'workflow' },
]

function paletteActions(engine: Engine | null, canvasId: string | null): Action[] {
  const { mode, selection } = useCanvas.getState()
  const pages: Action[] = canvasId
    ? PAGES.map(({ tab, title, hint, icon }, i) => ({
        id: `page-${tab}`,
        group: '前往',
        title,
        hint,
        icon,
        shortcut: `alt+${i + 1}`,
        words: '前往 页面 切换',
        run: () => (tab === 'image' || tab === 'video' ? goStage(tab) : switchMode(tab)),
      }))
    : []
  const view: Action[] =
    engine && mode === 'flow'
      ? [
          {
            id: 'view-fit',
            group: '视图',
            title: '适应画布',
            hint: '缩放到能看见全部内容',
            icon: 'fit',
            shortcut: 'shift+1',
            words: '缩放 全部',
            run: () => engine.zoomToFit(),
          },
          ...(selection
            ? [
                {
                  id: 'view-selection',
                  group: '视图' as const,
                  title: '缩放到选中',
                  hint: '放大显示选中的元素',
                  icon: 'locate' as const,
                  shortcut: 'shift+2',
                  words: '定位',
                  run: () => engine.zoomToFit(engine.selection.values()),
                },
              ]
            : []),
        ]
      : []
  const open: Action[] = [
    ...(canvasId
      ? [
          {
            id: 'open-tasks',
            group: '打开' as const,
            title: '任务',
            hint: '排队、运行中和最近结束的任务',
            icon: 'tasks' as const,
            words: '进度 失败',
            run: () => useCanvas.getState().toggleTasks(true),
          },
          {
            id: 'open-history',
            group: '打开' as const,
            title: '生成历史',
            hint: '这张画布生成过的结果',
            icon: 'history' as const,
            words: '记录 版本',
            run: () => useCanvas.getState().toggleHistory(true),
          },
          {
            id: 'open-library',
            group: '打开' as const,
            title: '资产库',
            hint: '保存的角色、场景、道具、风格和音色',
            icon: 'library' as const,
            run: () => useLibrary.getState().show('character'),
          },
        ]
      : []),
    {
      id: 'open-shortcuts',
      group: '打开',
      title: '快捷键',
      hint: '查看当前页面的快捷键',
      icon: 'keyboard',
      shortcut: '?',
      words: '键盘 帮助',
      run: () => useCanvas.getState().toggleShortcuts(true),
    },
    {
      id: 'open-settings',
      group: '打开',
      title: '设置',
      hint: '模型平台、备份和插件',
      icon: 'settings',
      words: '密钥 主题 模型',
      run: () => window.dispatchEvent(new CustomEvent('plein:open-settings')),
    },
    {
      id: 'open-welcome',
      group: '打开',
      title: '新手引导',
      hint: '重新查看模型平台设置和开始方式',
      icon: 'info',
      words: '欢迎 入门 教程',
      run: reopenWelcome,
    },
  ]
  return [...pages, ...view, ...open]
}

const groupOf = (item: Item) =>
  item.kind === 'cap' ? '操作' : item.kind === 'action' ? item.action.group : '助手'

/** 命令说明的第一句：列表里只放得下一行 */
const brief = (text: string) => text.split(/[。：]/)[0] ?? text

/**
 * ⌘K 命令面板：列出对当前选区可用的能力（与智能体同一套），参数从选区来；
 * 搜不到想要的，回车把这句话交给小满去做。
 */
export function CommandPalette({ canvasId }: { canvasId: string | null }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || composingKey(e) || e.repeat) return
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        if (
          document.querySelector(
            '[data-plein-pending-panel], :is([role="dialog"], [role="alertdialog"]):not(.plein-palette):not([data-plein-exiting])',
          )
        )
          return
        if (
          isEditableTarget(e.target) &&
          !(e.target instanceof Element && e.target.closest('.plein-palette'))
        )
          return
        e.preventDefault()
        setOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  return (
    <AnimatePresence>
      {open && <Palette canvasId={canvasId} onClose={() => setOpen(false)} />}
    </AnimatePresence>
  )
}

function Palette({ canvasId, onClose }: { canvasId: string | null; onClose(): void }) {
  const engine = useCanvas((s) => s.engine)
  const catalog = useCatalog((s) => s.catalog)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const list = useRef<HTMLDivElement>(null)

  // 打开那一刻的选区：面板开着时画布不会变
  const selection = useMemo(() => [...(engine?.selection.values() ?? [])], [engine])
  // 插件能力在服务端跑，只有连着服务端的画布才能用
  const { data: plugins } = useQuery({
    queryKey: queryKeys.capabilities,
    queryFn: api.capabilities,
    enabled: !!canvasId,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const commands = useMemo<Command[]>(() => {
    if (!engine) return []
    const local = localCapabilities.list().flatMap((cap): Command[] => {
      const input = cap.palette?.fromSelection(selection, engine.doc)
      return input ? [{ kind: 'local', cap, input: input as Record<string, unknown> }] : []
    })
    const remote = (canvasId ? (plugins ?? []) : []).flatMap((cap): Command[] =>
      cap.palette === 'always' || (cap.palette === 'selection' && selection.length)
        ? [{ kind: 'plugin', cap }]
        : [],
    )
    return [...local, ...remote]
  }, [engine, selection, plugins, canvasId])

  const q = query.trim()
  // 面板开着时页面和选区不变，动作清单只算一次
  const actions = useMemo(() => paletteActions(engine, canvasId), [engine, canvasId])
  const items = useMemo<Item[]>(() => {
    const term = q.toLowerCase()
    const match = (...texts: Array<string | undefined>) =>
      !term || texts.some((text) => text?.toLowerCase().includes(term))
    const out: Item[] = [
      ...commands
        .filter(({ cap }) => match(cap.title, cap.name, brief(cap.description)))
        .map((command) => ({ kind: 'cap' as const, command })),
      ...actions
        .filter((action) => match(action.title, action.hint, action.words))
        .map((action) => ({ kind: 'action' as const, action })),
    ]
    if (q && canvasId) out.push({ kind: 'agent', text: q })
    return out
  }, [commands, actions, q, canvasId])

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const run = async (item: Item) => {
    onClose()
    if (item.kind === 'action') {
      item.action.run()
      return
    }
    if (!engine) return
    const { notify } = useCanvas.getState()
    if (item.kind === 'agent') {
      const agent = useAgent.getState()
      agent.toggle(true)
      await agent.send(item.text, selection)
      return
    }
    const command = item.command
    if (command.kind === 'plugin') return runPlugin(command.cap)
    const { cap, input } = command
    // 一条命令单独算一步撤销，不和前后紧挨着的编辑合并
    engine.doc.undo.stopCapturing()
    try {
      const result = await localCapabilities.invoke(cap.name, localContext(engine, catalog), input)
      engine.doc.undo.stopCapturing()
      reveal(result)
    } catch (err) {
      notify(err instanceof CapabilityError ? err.message : `${cap.title}失败`)
    }
  }

  /** 插件能力在服务端执行；改了画布的，提示里给一个“撤销”整次撤回 */
  const runPlugin = async (cap: PluginCapabilityInfo) => {
    if (!canvasId) return
    const { notify } = useCanvas.getState()
    try {
      const out = await api.callCapability(canvasId, cap.name, { selection })
      let result: unknown = out.result
      try {
        result = JSON.parse(out.result)
      } catch {}
      reveal(result)
      const said =
        typeof result === 'string'
          ? result
          : typeof (result as { note?: unknown })?.note === 'string'
            ? (result as { note: string }).note
            : `${cap.title}：完成`
      const undo = out.undo
      notify(
        said.slice(0, 120),
        undo
          ? {
              label: '撤销',
              run: () =>
                api.undoCapabilityCall(undo).catch((err) => {
                  notify(err instanceof ApiError ? err.message : '撤销失败')
                }),
            }
          : undefined,
      )
    } catch (err) {
      notify(err instanceof ApiError ? err.message : `${cap.title}失败`)
    }
  }

  /** 新建的选中并高亮，铺出的分组带镜头过去；有提示语就显示 */
  const reveal = (result: unknown) => {
    if (!engine || !result || typeof result !== 'object') return
    const r = result as Record<string, unknown>
    const ids = [
      ...(typeof r.id === 'string' ? [r.id] : []),
      ...(Array.isArray(r.frames) ? r.frames : []),
      ...(typeof r.frame_id === 'string' ? [r.frame_id] : []),
      ...(Array.isArray(r.ids) ? r.ids : []),
      ...(Array.isArray(r.created) ? r.created : []),
    ].filter((v): v is string => typeof v === 'string')
    if (ids.length) {
      engine.selection.set(ids)
      engine.flash(ids)
      if (Array.isArray(r.frames) || Array.isArray(r.created)) engine.flyTo(ids)
    }
    if (typeof r.notice === 'string') useCanvas.getState().notify(r.notice)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (composingKey(e.nativeEvent)) {
      e.stopPropagation()
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const n = items.length
      if (n) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = items[active]
      if (item) void run(item)
    }
  }

  const scope = selection.length ? `选中的 ${selection.length} 个元素` : '整个画布'
  return (
    <Modal
      label="命令面板"
      onClose={onClose}
      isolateKeys
      size="sm"
      className="plein-palette self-start sm:mt-24"
    >
      <div className="flex items-center gap-2 border-b border-line px-4">
        <span className="text-ink-subtle">
          <Icon name="search" />
        </span>
        <input
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- 打开面板就是为了输入
          autoFocus
          className="h-13 min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink-subtle"
          placeholder={canvasId ? '搜索命令，或直接告诉小满要做什么…' : '搜索命令…'}
          aria-label="搜索命令"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
          role="combobox"
          data-plein-inline-list=""
          aria-expanded
          aria-controls="plein-palette-list"
          aria-activedescendant={items.length ? `plein-palette-${active}` : undefined}
        />
        <span className="flex-none text-2xs text-ink-subtle">{scope}</span>
      </div>
      <div
        ref={list}
        id="plein-palette-list"
        role="listbox"
        aria-label="命令"
        className="flex max-h-[min(420px,60vh)] flex-col overflow-y-auto p-2"
      >
        {items.length === 0 && (
          <p className="px-3 py-6 text-center text-sm text-ink-subtle">
            {selection.length ? '没有适用于选区的命令' : '先选中元素，或输入你想做的事'}
          </p>
        )}
        {items.map((item, i) => (
          <Fragment
            key={
              item.kind === 'cap'
                ? `${item.command.kind}:${item.command.cap.name}`
                : item.kind === 'action'
                  ? item.action.id
                  : item.kind
            }
          >
            {(i === 0 || groupOf(items[i - 1]!) !== groupOf(item)) && (
              <div role="presentation" className="ui-menu-label">
                {groupOf(item)}
              </div>
            )}
            <div
              id={`plein-palette-${i}`}
              data-index={i}
              role="option"
              aria-selected={i === active}
              tabIndex={-1}
              className="plein-palette-item ui-menu-item flex-none cursor-pointer"
              style={{ '--i': i } as React.CSSProperties}
              onPointerMove={() => setActive(i)}
              onClick={() => void run(item)}
              onKeyDown={() => {}}
            >
              {item.kind === 'cap' ? (
                <>
                  <span className="flex size-7 flex-none items-center justify-center plein-palette-icon rounded-md bg-hover text-ink-muted">
                    <Icon
                      name={
                        ICONS[item.command.cap.name] ??
                        (item.command.kind === 'plugin' ? 'puzzle' : 'sparkle')
                      }
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{item.command.cap.title}</span>
                    <span className="truncate text-2xs text-ink-subtle">
                      {brief(item.command.cap.description)}
                    </span>
                  </span>
                  {item.command.kind === 'local' && item.command.cap.palette?.shortcut && (
                    <kbd className="ui-keycap flex-none">
                      {shortcut(item.command.cap.palette.shortcut)}
                    </kbd>
                  )}
                  {item.command.kind === 'plugin' && (
                    <span className="flex-none text-2xs text-ink-subtle">
                      {item.command.cap.plugin}
                    </span>
                  )}
                </>
              ) : item.kind === 'action' ? (
                <>
                  <span className="flex size-7 flex-none items-center justify-center plein-palette-icon rounded-md bg-hover text-ink-muted">
                    <Icon name={item.action.icon} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{item.action.title}</span>
                    <span className="truncate text-2xs text-ink-subtle">{item.action.hint}</span>
                  </span>
                  {item.action.shortcut && (
                    <kbd className="ui-keycap flex-none">{shortcut(item.action.shortcut)}</kbd>
                  )}
                </>
              ) : (
                <>
                  <span className="flex size-7 flex-none items-center justify-center">
                    <Mascot mood="idle" size={26} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">让小满来做</span>
                    <span className="truncate text-2xs text-ink-subtle">「{item.text}」</span>
                  </span>
                  {i === active && <kbd className="ui-keycap flex-none">{shortcut('enter')}</kbd>}
                </>
              )}
            </div>
          </Fragment>
        ))}
      </div>
    </Modal>
  )
}
