import { LocalDrafts } from '../checkpoints/LocalDrafts'
import { PresetManager } from '../presets/PresetManager'
import type { PresetTarget } from '../presets/catalog'
import { DataMaintenance } from './DataMaintenance'
import { DataDirectorySettings } from './DataDirectorySettings'
import { ProviderSettings } from './ProviderSettings'
import { Group } from './SettingsGroup'
import { useQuery } from '@tanstack/react-query'
import { useShallow } from 'zustand/react/shallow'
import { Fragment, useEffect, useState } from 'react'
import { api } from '../../api/client'
import { queryKeys } from '../../api/query'
import { desktop } from '../../desktop'
import { useCatalog } from '../../stores/catalog'
import { useTheme } from '../../stores/theme'
import { Button } from '../../ui/Button'
import { Icon, type IconName } from '../../ui/icons'
import { Modal, ModalHeader } from '../../ui/Modal'
import { THEME_OPTIONS } from '../../ui/ThemeToggle'
import { ExternalMcp } from './ExternalMcp'
import { LocalPlugins } from './LocalPlugins'
import { LocalClis } from '../agent/LocalClis'
import { useAgent } from '../agent/store'
import { SkillBrowser } from '../agent/AgentSkills'
import { SlidePill, SlideSwap } from '../../ui/Slide'
import { UpdateContent } from '../../shell/DesktopUpdates'
import { reopenWelcome } from '../onboarding/reopen'

export { ProviderRow } from './ProviderSettings'

export type Section =
  | 'appearance'
  | 'presets'
  | 'providers'
  | 'local'
  | 'mcp'
  | 'plugins'
  | 'skills'
  | 'data'
  | 'updates'

/** 设置：左侧分区导航，右侧当前分区 */
export function SettingsDialog({
  onClose,
  initial,
  preset,
}: {
  onClose(): void
  initial?: Section
  preset?: PresetTarget
}) {
  const {
    catalog,
    load,
    error: catalogError,
  } = useCatalog(useShallow((s) => ({ catalog: s.catalog, load: s.load, error: s.error })))
  const [section, setSection] = useState<Section>(initial ?? 'providers')
  const [presetTarget, setPresetTarget] = useState(preset)
  const [openProvider, setOpenProvider] = useState<string | null>(null)
  useEffect(() => {
    void load()
  }, [load])
  const { data: externalMcp } = useQuery({
    queryKey: queryKeys.mcpExternal,
    queryFn: api.externalMcp,
  })
  // 本机 CLI 只在本机模式可用：那时状态里才有 Claude Code / Codex
  const agentStatus = useAgent((s) => s.status)
  useEffect(() => {
    if (!useAgent.getState().status) void useAgent.getState().loadStatus()
  }, [])
  const localCli = !!agentStatus?.agents.some((a) => a.id !== 'builtin')
  const providers = catalog?.providers ?? []
  const plugins = catalog?.plugins ?? []
  const builtin = plugins.filter((p) => p.builtin)
  const sections: Array<{
    id: Section
    label: string
    icon: IconName
    badge?: number
    /** 技术向分区归在「高级」标题下，排在常用分区之后 */
    advanced?: boolean
  }> = [
    {
      id: 'providers',
      label: '模型平台',
      icon: 'sparkle',
      badge: providers.filter((p) => p.enabled && p.configured).length,
    },
    { id: 'presets', label: '创作预设', icon: 'presets' },
    { id: 'appearance', label: '通用', icon: 'sliders' },
    { id: 'data' as const, label: '数据与备份', icon: 'folder' as const },
    ...(desktop ? [{ id: 'updates' as const, label: '应用更新', icon: 'download' as const }] : []),
    ...(localCli
      ? [{ id: 'local' as const, label: '本机 AI', icon: 'terminal' as const, advanced: true }]
      : []),
    { id: 'skills', label: '技能与画布能力', icon: 'wand', advanced: true },
    // 对外开放 MCP 只在本机模式可用：其他模式下接口返回 403，不显示这一栏
    ...(externalMcp
      ? [{ id: 'mcp' as const, label: 'MCP', icon: 'plug' as const, advanced: true }]
      : []),
    { id: 'plugins', label: '插件', icon: 'puzzle', badge: plugins.length, advanced: true },
  ]
  const current = sections.find((s) => s.id === section) ?? sections[0]!

  return (
    <Modal
      label="设置"
      onClose={onClose}
      top
      size="lg"
      tall
      className="settings-dialog sm:flex-row"
    >
      <nav
        aria-label="设置分区"
        className="settings-nav ui-slide ui-scrollbar flex min-h-0 flex-none gap-1 overflow-x-auto border-b border-line bg-surface-2 p-2 sm:w-56 sm:flex-col sm:overflow-x-hidden sm:overflow-y-auto sm:border-r sm:border-b-0 sm:p-3"
      >
        <h2 className="hidden px-related pt-tight pb-3 text-lg font-semibold sm:block">设置</h2>
        <SlidePill variant="seg" />
        {sections.map((s, i) => (
          <Fragment key={s.id}>
            {s.advanced && !sections[i - 1]?.advanced && (
              <h3 className="mt-block mb-tight hidden flex-none px-related text-2xs font-semibold text-ink-subtle sm:block">
                高级
              </h3>
            )}
            <button
              type="button"
              aria-current={s.id === current.id ? 'page' : undefined}
              onClick={() => {
                if (s.id !== 'presets') setPresetTarget(undefined)
                setSection(s.id)
              }}
              className={`settings-nav-item flex h-8 flex-none items-center gap-block rounded-md px-related text-sm transition-colors ${
                s.id === current.id ? 'text-ink' : 'text-ink-muted hover:bg-hover hover:text-ink'
              }`}
            >
              <Icon name={s.icon} />
              <span className="flex-1 text-left">{s.label}</span>
              {!!s.badge && (
                <span className="hidden text-2xs text-ink-subtle tabular-nums sm:inline">
                  {s.badge}
                </span>
              )}
            </button>
          </Fragment>
        ))}
      </nav>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ModalHeader title={current.label} onClose={onClose} divider={false} />
        <div className="settings-content ui-scrollbar flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-5 pt-tight pb-5">
          {/* 分区导航是竖排的：内容按上下方向滑入 */}
          <SlideSwap
            index={sections.indexOf(current)}
            axis="y"
            className="flex w-full flex-col gap-6"
            preserveState
          >
            {current.id === 'appearance' && (
              <Group title="主题" hint="跟随系统时，会随系统的浅色 / 深色自动切换">
                <Appearance />
              </Group>
            )}
            {current.id === 'appearance' && (
              <Group title="新手引导" hint="再看一遍首次使用引导：接入模型平台、开始第一个项目">
                <div>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      // 先关设置再开引导，避免两层弹窗叠在一起
                      onClose()
                      reopenWelcome()
                    }}
                  >
                    重新打开新手引导
                  </Button>
                </div>
              </Group>
            )}
            {current.id === 'presets' &&
              (!catalog && catalogError ? (
                <div role="alert" className="flex flex-wrap items-center gap-related">
                  <span>读取创作预设失败，{catalogError}</span>
                  <Button variant="secondary" onClick={() => void load()}>
                    重试
                  </Button>
                </div>
              ) : catalog ? (
                <PresetManager target={presetTarget} />
              ) : (
                <p role="status">正在读取创作预设…</p>
              ))}
            <div hidden={current.id !== 'providers'}>
              <ProviderSettings
                catalog={catalog}
                catalogError={catalogError}
                load={load}
                openProvider={openProvider}
                onToggleOpen={(id) => setOpenProvider(openProvider === id ? null : id)}
                active={current.id === 'providers'}
              />
            </div>
            {current.id === 'local' && (
              <Group
                title="命令行 AI"
                hint="小满可以直接用你电脑上已登录的 Claude Code 或 Codex，沿用它们自己的账号、MCP 和 skill"
              >
                <LocalClis />
              </Group>
            )}
            {current.id === 'mcp' && (
              <Group
                title="让其他 AI 应用连进来"
                hint="生成令牌后，Claude Code、Cursor、Claude Desktop 等应用可以用同一套工具操作画布；只接受本机的连接"
              >
                <ExternalMcp />
              </Group>
            )}
            {current.id === 'skills' && <SkillBrowser />}
            {current.id === 'plugins' && (
              <Group
                title="本机插件"
                hint="第三方插件默认不启用，看过它要的权限再打开；启用后在单独的进程里运行"
              >
                <LocalPlugins />
              </Group>
            )}
            {current.id === 'plugins' && (
              <Group
                title="内置插件"
                hint={`随应用提供，共 ${builtin.length} 个${builtin.every((p) => p.status === 'active') ? '，均已加载' : ''}`}
              >
                <ul className="grid gap-x-group rounded-lg px-block py-tight ring-1 ring-line compact:grid-cols-2">
                  {builtin.map((p) => (
                    <li
                      key={p.id}
                      className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-related"
                    >
                      <span className="min-w-0 truncate text-sm" title={p.id}>
                        {p.name}
                      </span>
                      <span className="flex-1 text-xs text-ink-subtle tabular-nums">
                        {p.version}
                      </span>
                      {p.status !== 'active' && (
                        <span className="ui-tag ui-tag-danger">加载失败</span>
                      )}
                      {p.error && (
                        <span className="basis-full pb-tight text-xs break-words text-danger">
                          {p.error}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </Group>
            )}
            {current.id === 'data' && (
              <>
                {desktop && <DataDirectorySettings desktop={desktop} />}
                <LocalDrafts />
                <DataMaintenance />
              </>
            )}
            {current.id === 'updates' && <UpdateContent />}
          </SlideSwap>
        </div>
      </div>
    </Modal>
  )
}

/** 外观：主题三选一 */
function Appearance() {
  const pref = useTheme((s) => s.pref)
  const setPref = useTheme((s) => s.setPref)
  return (
    <fieldset aria-label="主题" className="settings-themes ui-slide">
      <SlidePill variant="accent" />
      {THEME_OPTIONS.map((o) => (
        <button
          key={o.pref}
          type="button"
          aria-label={o.label}
          aria-pressed={pref === o.pref}
          onClick={() => setPref(o.pref)}
          className="settings-theme"
        >
          <ThemePreview mode={o.pref} />
          <span className="settings-theme-caption">
            <Icon name={o.icon} size={14} />
            <span>{o.label}</span>
          </span>
          <span className="settings-theme-check" aria-hidden="true">
            <Icon name="check" size={12} />
          </span>
        </button>
      ))}
    </fieldset>
  )
}

/** 用编辑器自身的结构预览主题；独立配色让深浅选择在任一当前主题下都可辨认。 */
function ThemePreview({ mode }: { mode: 'system' | 'light' | 'dark' }) {
  return (
    <span className="settings-theme-preview" data-mode={mode} aria-hidden="true">
      {(['light', 'dark'] as const).map((theme) => (
        <span key={theme} className="settings-theme-scene" data-scheme={theme}>
          <span className="settings-theme-header">
            <span className="settings-theme-brand" />
            <span className="settings-theme-line" />
            <span className="settings-theme-avatar" />
          </span>
          <span className="settings-theme-sidebar">
            <span className="settings-theme-line" />
            <span className="settings-theme-line" />
            <span className="settings-theme-line" />
          </span>
          <span className="settings-theme-link" />
          <span className="settings-theme-node settings-theme-node-text">
            <span className="settings-theme-line" />
            <span className="settings-theme-line" />
            <span className="settings-theme-line" />
          </span>
          <span className="settings-theme-node settings-theme-node-image">
            <span />
          </span>
          <span className="settings-theme-tools">
            <span />
            <span />
            <span />
          </span>
        </span>
      ))}
    </span>
  )
}
