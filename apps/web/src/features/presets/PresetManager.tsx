import { builtinPreset, type CreativePreset, type PresetKind } from '@plein/nodes'
import { useState, useRef } from 'react'
import { ApiError } from '../../api/client'
import { useCatalog } from '../../stores/catalog'
import { useSession } from '../../stores/session'
import { Button } from '../../ui/Button'
import { confirmDialog } from '../../ui/Dialog'
import { Icon } from '../../ui/icons'
import { Input } from '../../ui/Input'
import { AnimatePresence } from '../../ui/motion'
import { Segmented } from '../../ui/Segmented'
import { Select } from '../../ui/Select'
import { LookSwatch } from '../studio/LookSwatch'
import { PalettePreview, PresetPreview } from '../studio/Previews'
import {
  GROUPS,
  LABELS,
  newPreset,
  parameterSummary,
  type PresetTarget,
  usePresets,
} from './catalog'
import { type EditPreset, PresetEditor } from './PresetEditor'
import { PresetCover } from './PresetCover'

const groups = (Object.keys(GROUPS) as Array<keyof typeof GROUPS>).map((value) => ({
  value,
  label: value,
}))
const fields = (group: keyof typeof GROUPS): readonly PresetKind[] => GROUPS[group]

function draft(p: CreativePreset, copy: boolean): EditPreset {
  const { id: _id, revision: _revision, ...initial } = p
  if (!copy) return { original: p, initial }
  return { initial: { ...initial, title: initial.title.slice(0, 35) + ' 副本' } }
}

function Preview({ item }: { item: CreativePreset }) {
  if (item.images?.[0]) return <PresetCover id={item.images[0]} />
  if (item.colors)
    return item.kind === 'style' ? (
      <LookSwatch tone={item.colors} />
    ) : (
      <PalettePreview colors={item.colors} />
    )
  if (/^plein\/(cam|angle|light)-/.test(item.id)) return <PresetPreview id={item.id} />
  return (
    <Icon
      name={item.kind === 'music' ? 'audio' : item.kind === 'style' ? 'palette' : 'presets'}
      size={16}
    />
  )
}

export function PresetManager({ target }: { target?: PresetTarget }) {
  const [kind, setKind] = useState<PresetKind>(target?.kind ?? 'style')
  const [query, setQuery] = useState('')
  // 上一个弹窗退场时可以立即打开下一项。每次单独挂载，避免复用上次未卸载的草稿。
  const nextKey = useRef(0)
  const [edit, setEdit] = useState<(EditPreset & { key: number }) | null>(() =>
    target?.template !== undefined ? { key: 0, initial: newPreset(target) } : null,
  )
  const startEdit = (draft: EditPreset) => setEdit({ ...draft, key: ++nextKey.current })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const items = usePresets()
  const viewer = useSession((s) => s.info?.principal?.role === 'viewer')
  const current = groups.find(({ value }) => fields(value).includes(kind))!.value
  const word = query.trim().toLowerCase()
  const matches = items.filter(
    (item) =>
      item.kind === kind &&
      [
        item.title,
        item.template,
        item.description,
        item.positive,
        item.still,
        parameterSummary(item),
      ].some((s) => s?.toLowerCase().includes(word)),
  )
  const choose = (kind: PresetKind) => {
    setKind(kind)
    setQuery('')
    setError('')
    setStatus('')
  }
  const remove = async (p: CreativePreset) => {
    if (!p.revision) return
    const reset = !!builtinPreset(p.id)
    const label = reset ? '恢复默认' : '删除'
    if (
      !(await confirmDialog({
        title: reset ? '将「' + p.title + '」恢复为内置预设？' : '删除预设「' + p.title + '」？',
        message:
          (reset ? '当前修改会被内置版本替换。' : '此操作无法撤销。') + '已写入作品的内容会保留。',
        confirmLabel: label,
        danger: true,
      }))
    )
      return
    setError('')
    setStatus('')
    setBusy(true)
    try {
      await useCatalog.getState().changePreset({ action: 'remove', id: p.id, revision: p.revision })
      setStatus(reset ? '已恢复内置预设' : '已删除「' + p.title + '」')
      setQuery('')
    } catch (e) {
      if (e instanceof ApiError && (e.status === 409 || e.status === 404))
        void useCatalog.getState().load()
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const hints: Partial<Record<PresetKind, string>> = {
    style: '创作页和画布生成器共用这些画风。',
    'camera.shot': '用于画布生成器。分镜表使用固定的五档景别。',
    'camera.move': '可用于视频生成器、镜头语言和分段运镜。',
    music: '可用于成片配乐和画布配乐节点。',
    transition: '用于成片的默认转场或单个片段的入场。',
    pacing: '拆镜时指定镜长，剪辑时设置播放速度和对白间隔。',
    speech: '仅调整语气和语速，保留音色和台词。',
    action: '分镜图用起始姿态，视频用动作过程。',
    negative: '优先使用模型的负面提示词字段，其他模型使用正向写法。',
    bundle: '可以组合已有预设和生成参数。未选择的项目保持不变。',
  }
  const hint =
    hints[kind] ??
    (GROUPS.创作配方.some((k) => k === kind)
      ? '在生成器的创作配方或行首输入 / 选用。'
      : '在创作页或画布生成器中选用。')
  return (
    <section aria-label="创作预设" className="flex min-w-0 flex-col gap-block">
      <div className="sticky top-0 z-10 flex flex-col gap-related bg-surface pb-tight">
        <div className="flex flex-wrap items-center justify-between gap-related">
          <div className="preset-groups">
            <Segmented
              label="预设分组"
              value={current}
              options={groups}
              disabled={busy}
              onChange={(group) => choose(fields(group)[0]!)}
            />
          </div>
          <div className="preset-group-select">
            <Select
              aria-label="预设分组"
              value={current}
              options={groups}
              disabled={busy}
              onChange={(key) => choose(fields(key as keyof typeof GROUPS)[0]!)}
            />
          </div>
          <Input
            type="search"
            className="min-w-0 flex-1 basis-32 sm:max-w-60"
            aria-label="搜索预设"
            placeholder="搜索名称或提示词"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-tight">
          <div
            role="group"
            aria-label="预设类别"
            className="flex flex-1 flex-wrap items-center gap-tight"
          >
            {fields(current).map((key) => (
              <Button
                key={key}
                variant={key === kind ? 'secondary' : 'quiet'}
                size="sm"
                aria-pressed={key === kind}
                disabled={busy}
                onClick={() => choose(key)}
              >
                {LABELS[key]}
              </Button>
            ))}
          </div>
          {!viewer && (
            <Button
              variant="primary"
              disabled={busy}
              aria-label={'新建' + LABELS[kind]}
              onClick={() => startEdit({ initial: newPreset({ kind }) })}
            >
              <Icon name="plus" size={16} />
              <span>
                新建<span className="max-sm:hidden">{LABELS[kind]}</span>
              </span>
            </Button>
          )}
        </div>
        <p className="ui-help">{hint}修改和删除预设不会改写已有作品。</p>
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
        {status && (
          <p role="status" className="text-xs text-ink-muted">
            {status}
          </p>
        )}
      </div>
      {!matches.length && <p className="py-6 text-center text-ink-subtle">没有找到匹配的预设</p>}
      {[false, true].map((builtin) => {
        const rows = matches.filter((p) => !!builtinPreset(p.id) === builtin)
        if (!rows.length) return null
        return (
          <section key={String(builtin)} aria-label={builtin ? '内置预设' : '我的预设'}>
            <h3 className="flex items-center gap-related py-tight text-xs font-medium text-ink-subtle">
              {builtin ? '内置预设' : '我的预设'}
              <span className="ui-tag">{rows.length}</span>
            </h3>
            <ul className="divide-y divide-line">
              {rows.map((p) => (
                <li
                  key={p.id}
                  className="flex min-w-0 flex-wrap items-center gap-related py-block sm:flex-nowrap sm:gap-block"
                >
                  <span
                    aria-hidden
                    className="preset-preview flex h-9 w-14 flex-none items-center justify-center overflow-hidden rounded-md bg-surface-2 text-ink-subtle"
                  >
                    <Preview item={p} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-related">
                      <span className="truncate font-medium" title={p.title}>
                        {p.title}
                      </span>
                      {builtin && p.revision && <span className="ui-tag flex-none">已修改</span>}
                      {!!p.images?.length && (
                        <span
                          className="inline-flex flex-none items-center gap-1 text-xs text-ink-subtle"
                          aria-label={p.images.length + ' 张参考图'}
                        >
                          <Icon name="image" size={14} />
                          {p.images.length}
                        </span>
                      )}
                    </div>
                    <p
                      title={p.template}
                      className="mt-tight line-clamp-2 text-xs break-words text-ink-muted"
                    >
                      {[parameterSummary(p), p.template].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  {!viewer && (
                    <div className="flex flex-none items-center gap-tight max-sm:w-full max-sm:justify-end">
                      <Button
                        variant="quiet"
                        size="sm"
                        aria-label={'编辑「' + p.title + '」'}
                        disabled={busy}
                        onClick={() => startEdit(draft(p, false))}
                      >
                        <Icon name="pencil" size={14} />
                        编辑
                      </Button>
                      <Button
                        variant="quiet"
                        size="sm"
                        iconOnly
                        title="复制为新预设"
                        aria-label={'复制「' + p.title + '」'}
                        disabled={busy}
                        onClick={() => startEdit(draft(p, true))}
                      >
                        <Icon name="copy" size={14} />
                      </Button>
                      {p.revision && (
                        <Button
                          variant={builtin ? 'quiet' : 'danger'}
                          size="sm"
                          iconOnly={!builtin}
                          title={builtin ? '恢复默认' : '删除预设'}
                          aria-label={(builtin ? '恢复默认' : '删除') + '「' + p.title + '」'}
                          disabled={busy}
                          onClick={() => void remove(p)}
                        >
                          <Icon name={builtin ? 'undo' : 'trash'} size={14} />
                          {builtin && '恢复默认'}
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )
      })}
      <AnimatePresence>
        {edit && !viewer && (
          <PresetEditor
            key={edit.key}
            edit={edit}
            close={() => setEdit(null)}
            saved={(id) => {
              setEdit(null)
              setError('')
              if (!edit.original) setQuery('')
              const item = useCatalog.getState().catalog?.presetEdits?.find((p) => p.id === id)
              setStatus('已保存「' + (item?.title ?? LABELS[kind]) + '」')
            }}
          />
        )}
      </AnimatePresence>
    </section>
  )
}
