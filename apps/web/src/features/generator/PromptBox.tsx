import { composingKey } from '@plein/canvas-core/keyboard'
import type { Engine } from '@plein/canvas-core'
import { type CanvasElement } from '@plein/doc'
import {
  findMentions,
  firstPlaceholder,
  matchProfile,
  mentionQuery,
  profileOptions,
  SLOT_LABELS,
  slashQuery,
  sortMentionTargets,
} from '@plein/nodes'
import type { PreparedInput, Catalog } from '@plein/protocol'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '../../ui/Button'
import { Modal, ModalHeader } from '../../ui/Modal'
import { AnimatePresence } from '../../ui/motion'
import { assetUrls } from '../../api/client'
import { Icon } from '../../ui/icons'
import { MentionTextarea, revealMentionCaret } from '../../ui/MentionTextarea'
import { Popover } from '../../ui/Popover'
import { findNode, mentionTargets, targetImages, upstreams } from '../../canvas/nodes'
import { useCatalog } from '../../stores/catalog'
import {
  boundReferenceTokens,
  referenceBindings,
  parseModelRef,
  referenceLabelStyle,
  referenceMediaLabel,
  type ReferenceIdentity,
} from '@plein/plugin-sdk'
import { referenceMedia } from './submittedMedia'
import { bindReferenceName, migrateReferenceNames, referenceName } from './referenceNames'
import { MentionPicker, type MentionChoice, type MentionPickerHandle } from './MentionPicker'

export type PromptPreset = Catalog['prompts'][number]

/** 候选列表最多列几项 */
const MAX_OPTIONS = 8

function promptSelection(input: HTMLTextAreaElement | null) {
  return (
    input && {
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      direction: input.selectionDirection,
      scroll: input.scrollTop / Math.max(1, input.scrollHeight - input.clientHeight),
    }
  )
}

function restorePromptFocus(
  target: HTMLTextAreaElement | null,
  selection: ReturnType<typeof promptSelection>,
) {
  if (target && selection) {
    const [start, end] = remapSelection(
      selection.value,
      target.value,
      selection.start,
      selection.end,
    )
    target.setSelectionRange(start, end, selection.direction)
    revealMentionCaret(target, selection.scroll)
  }
  return target
}

/**
 * 主提示词：本地草稿保证输入流畅，每次修改立即写入文档（协作端实时可见）；
 * 聚焦时也跟随文档更新，避免继续输入时把同伴的正文替换成旧稿。
 * 输入 @ 弹出画布上的角色、场景和有名字的图片，选中后插入 `@名字`；行首 / 弹出提示词预设。
 */
export function PromptBox({
  ref,
  engine,
  selfId,
  prepared,
  preparing = false,
  preparationError = false,
  value,
  presets,
  placeholder,
  onChange,
  onPreset,
  large = false,
}: {
  ref: React.RefObject<HTMLTextAreaElement | null>
  engine: Engine
  selfId: string
  prepared?: PreparedInput | null
  /** 编号只使用当前预览，刷新期间保留素材名称但禁止插入旧编号。 */
  preparing?: boolean
  preparationError?: boolean
  value: string
  presets: PromptPreset[]
  placeholder: string
  onChange(v: string): void
  onPreset(p: PromptPreset): void
  large?: boolean
}) {
  const picker = useRef<MentionPickerHandle>(null)
  const catalog = useCatalog((s) => s.catalog)
  const [expanded, setExpanded] = useState(false)
  const expandedRef = useRef<HTMLTextAreaElement>(null)
  const returnSelection = useRef<ReturnType<typeof promptSelection>>(null)
  const closeExpanded = () => {
    returnSelection.current = promptSelection(expandedRef.current)
    setExpanded(false)
  }
  const [draft, setDraft] = useState(value)
  const composing = useRef(false)
  const previous = useRef(value)
  const written = useRef<string | null>(null)
  const selection = useRef<{
    value: string
    start: number
    end: number
    direction: 'forward' | 'backward' | 'none'
  } | null>(null)
  // 正在输入的 @ 引用或行首 / 预设
  const [query, setQuery] = useState<{ kind: '@' | '/'; start: number; query: string } | null>(null)
  const [active, setActive] = useState(0)
  // 原生菜单编辑可能发生在窗口失焦期间；始终显示本地草稿，避免旧文档快照写回文本框。
  const shown = draft
  useLayoutEffect(() => {
    if (previous.current === value) return
    previous.current = value
    const local = written.current === value
    written.current = null
    if (local || composing.current) return
    const input = ref.current
    if (input && document.activeElement === input) {
      const [start, end] = remapSelection(
        input.value,
        value,
        input.selectionStart,
        input.selectionEnd,
      )
      selection.current = { value, start, end, direction: input.selectionDirection }
    }
    setDraft(value)
    setQuery(null)
    setActive(0)
  }, [value, ref])
  useLayoutEffect(() => {
    const pending = selection.current
    const input = ref.current
    if (!pending || !input || input.value !== pending.value) return
    selection.current = null
    if (document.activeElement === input)
      input.setSelectionRange(pending.start, pending.end, pending.direction)
  })
  // 序号顺序要和 findMentions 一致，否则插进去的 #2 运行时指向另一张卡
  const targets = sortMentionTargets(mentionTargets(engine).filter((t) => t.id !== selfId))
  const element = engine.doc.get(selfId)
  const capability = findNode(catalog, element?.nodeType)?.capability
  const referenceMode =
    capability === 'image.generate' ||
    (capability === 'video.generate' && element?.params?.mode === 'reference')
  useLayoutEffect(() => {
    const el = engine.doc.get(selfId)
    if (engine.doc.readOnly || !el || !referenceMode) return
    const current: ReferenceIdentity[] = [...upstreams(engine, selfId, catalog).values()]
      .flat()
      .flatMap((up) => {
        const value = up.value
        return value && (value.type === 'image' || value.type === 'video' || value.type === 'audio')
          ? [
              {
                type: value.type,
                assetId: value.assetId,
                source: up.source.id,
                sourcePort: up.sourcePort,
              },
            ]
          : []
      })
    const fresh = !preparing && prepared?.nodeId === selfId
    if (fresh) current.push(...referenceMedia(prepared, el.params))
    migrateReferenceNames(engine.doc, selfId, current, fresh && prepared.status === 'ready')
  })
  const q = query?.query.toLowerCase() ?? ''
  // 重名时给每张卡一条候选，插进提示词时自带 #序号，写完再改名字也不会串
  const counts = new Map<string, number>()
  for (const t of targets) counts.set(t.name, (counts.get(t.name) ?? 0) + 1)
  const seen = new Map<string, number>()
  // `@林夏/少` ：列出林夏档案里还没写的那几类（时期、服饰、表情、次音色）
  const profileOpts = (() => {
    if (query?.kind !== '@') return []
    const cut = query.query.lastIndexOf('/')
    if (cut < 0) return []
    const head = query.query.slice(0, cut)
    const seg = query.query.slice(cut + 1)
    const owner = targets.find((t, i) => {
      if (!t.profile && !t.sceneViews) return false
      const total = counts.get(t.name) ?? 1
      const nth = targets.slice(0, i + 1).filter((x) => x.name === t.name).length
      const insert = total > 1 ? `${t.name}#${nth}` : t.name
      return t.sceneViews ? head === insert : head === insert || head.startsWith(`${insert}/`)
    })
    if (owner?.sceneViews)
      return owner.sceneViews
        .filter((v) => v.name.includes(seg))
        .slice(0, MAX_OPTIONS)
        .map((v) => ({
          ...v,
          key: `scene:${v.id}`,
          insert: `${head}/${v.name}`,
          slot: 'scene' as const,
          period: undefined,
        }))
    if (!owner?.profile) return []
    const base = head.slice(0, head.indexOf('/') < 0 ? head.length : head.indexOf('/'))
    const written = matchProfile(head.slice(base.length), owner.profile).pick
    return profileOptions(owner.profile, written)
      .filter((o) => o.name.includes(seg))
      .slice(0, MAX_OPTIONS)
      .map((o) => ({
        ...o,
        key: `${o.slot}:${o.period ?? ''}:${o.name}`,
        insert: `${head}/${o.name}`,
      }))
  })()
  const mentionOptions = (query?.kind === '@' && !query.query.includes('/') ? targets : []).map(
    (t) => {
      const total = counts.get(t.name) ?? 1
      const nth = (seen.get(t.name) ?? 0) + 1
      seen.set(t.name, nth)
      return { ...t, total, nth, insert: total > 1 ? `${t.name}#${nth}` : t.name }
    },
  )
  const presetOptions =
    query?.kind === '/'
      ? presets
          .filter((p) => p.title.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
          .slice(0, MAX_OPTIONS)
      : []
  const count = mentionOptions.length + presetOptions.length + profileOpts.length
  const bound = boundReferenceTokens(shown, engine.doc.get(selfId)?.params)
  const mentions = findMentions(shown, targets).filter(
    (m) => !bound.some((t) => t.start === m.start),
  )
  // 编号只有一份：服务端给的最终提示词编号，直接拿来当编辑器里的徽标。
  const fresh = !preparing && prepared?.nodeId === selfId
  const sentTokens = new Map((prepared?.sent ?? []).map((item) => [item.index, item.token]))
  const labelStyle = referenceLabelStyle(
    capability,
    prepared?.model?.provider,
    prepared?.model && parseModelRef(prepared.model.ref)?.model,
  )
  const numbers =
    fresh && prepared
      ? prepared.promptReferences?.map((ref) => ({
          start: ref.start,
          end: ref.end,
          text: ref.text,
          labels: ref.indices.map((index) =>
            ref.kind === 'video' || ref.kind === 'audio'
              ? referenceMediaLabel(labelStyle, ref.kind, index)
              : (sentTokens.get(index) ?? `图${index}`),
          ),
          name: ref.name,
          ...(ref.elementId ? { id: ref.elementId } : {}),
          ...(ref.reason ? { reason: ref.reason } : {}),
          ...(ref.message ? { message: ref.message } : {}),
        }))
      : undefined
  const referenceState = referenceMode
    ? {
        bindings: element?.params,
        items: fresh
          ? referenceMedia(prepared!, element?.params, upstreams(engine, selfId, catalog))
          : [],
        pending: preparing || prepared?.nodeId !== selfId,
        ...(numbers ? { numbers } : {}),
      }
    : undefined
  const connectedIds = new Set<string>()
  const choices: MentionChoice[] = []
  if (element && referenceMode) {
    const tokens = boundReferenceTokens(shown, element.params)
    const pending = preparing || !prepared || prepared.nodeId !== selfId
    const connected = upstreams(engine, selfId, catalog)
    const items = !pending && prepared ? referenceMedia(prepared, element.params, connected) : []
    for (const [port, sources] of connected)
      for (const up of sources) {
        connectedIds.add(up.source.id)
        const value = up.value
        if (!value || !['image', 'video', 'audio'].includes(value.type)) continue
        if (
          items.some(
            (item) =>
              item.port === port &&
              (!item.source || item.source === up.source.id) &&
              'assetId' in value &&
              item.assetId === value.assetId,
          )
        )
          continue
        const kind = value.type as 'image' | 'video' | 'audio'
        choices.push({
          key: `pending:${up.edgeId}`,
          name: up.source.name ?? '参考素材',
          insert: '',
          category: kind,
          description: preparationError
            ? '输入确认失败，请重试'
            : pending
              ? '正在确认参考素材…'
              : '未送入当前模型',
          thumbnail: kind === 'audio' || !('assetId' in value) ? undefined : value.assetId,
          poster: kind === 'video',
          used: false,
          connected: true,
          disabled: true,
        })
      }
    for (const item of items) {
      if (item.source) connectedIds.add(item.source)
      const source = item.source ? engine.doc.get(item.source) : undefined
      const identity: ReferenceIdentity = {
        type: item.type,
        assetId: item.assetId,
        ...(item.source ? { source: item.source } : {}),
        ...(item.sourcePort ? { sourcePort: item.sourcePort } : {}),
      }
      choices.push({
        key: item.token,
        connected: true,
        name: source?.name ?? referenceName(engine.doc, item),
        insert: referenceName(engine.doc, item),
        identity,
        category: item.type,
        description: `@${referenceName(engine.doc, item)}`,
        thumbnail: item.type === 'audio' ? undefined : item.assetId,
        poster: item.type === 'video',
        used:
          tokens.some((t) => t.name === referenceName(engine.doc, item)) ||
          mentions.some((m) => m.id === item.source),
      })
    }
  }
  for (const t of mentionOptions) {
    // 搜索由菜单完成；名称的消歧序号仍使用完整画布目标集。
    const target = engine.doc.get(t.id)
    if (!target || connectedIds.has(t.id)) continue
    // 未连线的素材元素也是媒体，不能一律当成资产卡。
    const mediaKind =
      target.kind === 'image' || target.kind === 'video' || target.kind === 'audio'
        ? target.kind
        : undefined
    choices.push({
      key: t.id,
      name: t.total > 1 ? `${t.name} #${t.nth}` : t.name,
      insert: t.insert,
      ...(mediaKind && target.assetId
        ? {
            identity: {
              type: mediaKind,
              assetId: target.assetId,
              source: target.id,
              sourcePort: mediaKind,
            },
          }
        : {}),
      category: mediaKind ?? 'asset',
      description: targetKind(target),
      thumbnail:
        mediaKind === 'audio'
          ? undefined
          : mediaKind
            ? target.assetId
            : targetImages(engine, target)[0],
      poster: mediaKind === 'video',
      used: mentions.some((m) => m.id === t.id),
    })
  }

  const detect = (text: string, caret: number) => {
    const slash = presets.length ? slashQuery(text, caret) : null
    if (slash) return { kind: '/' as const, ...slash }
    const at = mentionQuery(text, caret, [
      ...targets,
      ...Object.keys(referenceBindings(element?.params)).map((name) => ({ id: name, name })),
      ...choices.filter((c) => !c.disabled).map((c) => ({ id: c.key, name: c.insert })),
    ])
    return at && { kind: '@' as const, ...at }
  }
  const update = (text: string, caret: number) => {
    setDraft(text)
    written.current = text
    onChange(text)
    setQuery(detect(text, caret))
    setActive(0)
  }
  /** 把正在输入的查询换成 replacement，然后选中 [selStart, selEnd)（相对替换起点） */
  const replaceQuery = (replacement: string, sel: (inserted: string) => [number, number]) => {
    if (!query) return
    const caret = query.start + 1 + query.query.length
    const text = `${shown.slice(0, query.start)}${replacement}${shown.slice(caret)}`
    update(text, -1)
    setQuery(null)
    const [a, b] = sel(replacement).map((n) => query.start + n)
    requestAnimationFrame(() => {
      ref.current?.focus()
      ref.current?.setSelectionRange(a!, b!)
    })
  }
  const insertName = (name: string) => {
    replaceQuery(`@${name} `, (r) => [r.length, r.length])
  }
  /** 用选中的完整身份绑定：同名异来源、同源不同输出口都按它自己来。 */
  const insertChoice = (choice: MentionChoice) => {
    // 参考模式按全画布身份消歧后绑定并插正文；非编号能力保持普通 @ 语法与可读名字，
    // 名字按可引用目标集合计算（避免服务端按名字无法解析的 #序号），
    // 持久身份仍由服务端按 binding.source 消费，正文与绑定键必须同名。
    const name = choice.identity
      ? bindReferenceName(
          engine.doc,
          selfId,
          choice.identity,
          referenceMode ? undefined : choice.insert,
        )
      : choice.insert
    insertName(name)
  }
  const applyPreset = (p: PromptPreset) => {
    onPreset(p)
    // 选中第一个【占位】，直接打字替换
    replaceQuery(p.template, (r) => {
      const hole = firstPlaceholder(r)
      return hole ? [hole.start, hole.end] : [r.length, r.length]
    })
  }
  const pick = (i: number) => {
    if (query?.kind === '/') applyPreset(presetOptions[i]!)
    else if (profileOpts.length) insertName(profileOpts[i]!.insert)
    else insertName(mentionOptions[i]!.insert)
  }
  /** 候选项：按下时不让文本框失焦 */
  const option = (key: string, i: number, onClick: () => void, body: React.ReactNode) => (
    <Button
      key={key}
      role="option"
      aria-selected={i === active}
      onPointerDown={(e) => e.preventDefault()}
      onClick={onClick}
      onPointerEnter={() => setActive(i)}
      variant="menu"
    >
      {body}
    </Button>
  )

  return (
    <div className="plein-prompt relative" data-large={large || undefined}>
      <MentionTextarea
        targets={targets}
        references={referenceState}
        onLocate={(id) => {
          if (!engine.doc.has(id)) return
          engine.selection.set([id])
          engine.zoomToFit([id])
        }}
        ref={ref}
        aria-label="提示词"
        value={shown}
        placeholder={placeholder}
        rows={3}
        onBlur={() => {
          composing.current = false
          // 素材菜单自己处理外部点击，允许搜索框获得焦点；行内候选按下时已阻止失焦。
          if (query?.kind !== '@' || query.query.includes('/')) setQuery(null)
        }}
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={(e) => {
          composing.current = false
          update(e.currentTarget.value, e.currentTarget.selectionStart)
        }}
        onChange={(e) => update(e.target.value, e.target.selectionStart)}
        onKeyDown={(e) => {
          if (composingKey(e.nativeEvent)) return
          if (query?.kind === '@' && !query.query.includes('/')) {
            picker.current?.handleKey(e)
            return
          }
          if (!count) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            const d = e.key === 'ArrowDown' ? 1 : -1
            setActive((a) => (a + d + count) % count)
          } else if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
            e.preventDefault()
            pick(active)
          } else if (e.key === 'Escape') {
            e.stopPropagation()
            setQuery(null)
          }
        }}
        className={`plein-prompt-input field-sizing-content ${large ? 'max-h-[65vh] min-h-80' : 'max-h-[65vh] min-h-72'} w-full resize-none bg-transparent px-4 py-3 text-base text-ink outline-none placeholder:text-ink-subtle`}
      />
      {!large && (
        <Button
          aria-label="放大编辑提示词"
          title="放大编辑提示词"
          variant="quiet"
          size="sm"
          iconOnly
          className="plein-prompt-expand absolute top-2 right-4"
          onClick={() => setExpanded(true)}
        >
          <Icon name="expand" size={14} />
        </Button>
      )}
      <AnimatePresence>
        {expanded && (
          <Modal
            label="编辑提示词"
            top
            isolateKeys
            initialFocus={() =>
              restorePromptFocus(expandedRef.current, promptSelection(ref.current))
            }
            finalFocus={() => restorePromptFocus(ref.current, returnSelection.current)}
            onClose={closeExpanded}
            size="lg"
          >
            <ModalHeader title="编辑提示词" onClose={closeExpanded} />
            <div className="ui-scrollbar overflow-auto">
              <PromptBox
                ref={expandedRef}
                engine={engine}
                selfId={selfId}
                prepared={prepared}
                preparing={preparing}
                preparationError={preparationError}
                value={value}
                presets={presets}
                placeholder={placeholder}
                onChange={onChange}
                onPreset={onPreset}
                large
              />
            </div>
          </Modal>
        )}
      </AnimatePresence>
      {presetOptions.length > 0 && ref.current && (
        <Popover
          anchor={ref.current}
          label="提示词预设"
          width={288}
          initialFocus={false}
          onClose={() => setQuery(null)}
        >
          <div role="listbox" aria-label="提示词预设">
            {presetOptions.map((p, i) =>
              option(
                p.id,
                i,
                () => applyPreset(p),
                <span className="ui-menu-text">
                  <span>
                    {p.title}
                    {p.images?.length ? ' · ' + p.images.length + ' 张参考图' : ''}
                  </span>
                  {p.description && <span className="ui-menu-desc truncate">{p.description}</span>}
                </span>,
              ),
            )}
          </div>
        </Popover>
      )}
      {profileOpts.length > 0 && ref.current && (
        <Popover
          anchor={ref.current}
          label="引用角色档案或场景视角"
          width={288}
          initialFocus={false}
          onClose={() => setQuery(null)}
        >
          <div role="listbox" aria-label="引用角色档案或场景视角">
            {profileOpts.map((o, i) =>
              option(
                o.key,
                i,
                () => insertName(o.insert),
                <>
                  {o.images[0] ? (
                    <img
                      src={assetUrls.variant(o.images[0], 'thumb-256')}
                      alt=""
                      className="size-6 flex-none rounded-sm object-cover"
                    />
                  ) : (
                    <span className="flex size-6 flex-none items-center justify-center rounded-sm bg-surface-3 text-ink-subtle">
                      <Icon name={SLOT_ICONS[o.slot]} size={12} />
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate">{o.name}</span>
                  <span className="text-xs text-ink-subtle">
                    {o.period ? `${o.period} · ` : ''}
                    {o.slot === 'scene' ? '场景视角' : SLOT_LABELS[o.slot]}
                  </span>
                </>,
              ),
            )}
          </div>
        </Popover>
      )}
      {query?.kind === '@' && !query.query.includes('/') && ref.current && (
        <MentionPicker
          key={query.start}
          ref={picker}
          anchor={ref.current}
          query={query.query}
          choices={choices}
          onPick={insertChoice}
          onClose={() => setQuery(null)}
        />
      )}
    </div>
  )
}

/** 按共同前后缀保留光标与选区的位置；参数文本仍沿用文档的整字段更新规则。 */
function remapSelection(
  before: string,
  after: string,
  start: number,
  end: number,
): [number, number] {
  if (before === after) return [start, end]
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix])
    prefix++
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  )
    suffix++
  const oldEnd = before.length - suffix
  const newEnd = after.length - suffix
  const map = (at: number) =>
    at < prefix ? at : at >= oldEnd ? at + after.length - before.length : Math.min(at, newEnd)
  return [map(start), map(end)]
}

const SLOT_ICONS = {
  scene: 'map',
  period: 'period',
  outfit: 'outfit',
  expression: 'expression',
  voiceState: 'mic',
} as const

function targetKind(t: CanvasElement) {
  if (t.kind === 'video') return '视频'
  if (t.kind === 'audio') return '音频'
  if (t.nodeType === 'plein/character') return '角色'
  if (t.nodeType === 'plein/scene') return '场景'
  if (t.nodeType === 'plein/prop') return '道具'
  if (t.nodeType === 'plein/style') return '风格'
  if (t.nodeType === 'plein/effect') return '特效'
  return '图片'
}
