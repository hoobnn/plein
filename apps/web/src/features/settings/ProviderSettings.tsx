import { capabilityLabel } from '@plein/nodes'
import type { Capability } from '@plein/plugin-sdk'
import type { Catalog, ProviderConfigView, ProviderInfo, ProviderTestResult } from '@plein/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../api/client'
import { Button } from '../../ui/Button'
import { ProviderIcon } from '../../ui/ProviderIcon'
import { Select } from '../../ui/Select'
import { type ObjectSchema, SchemaForm } from '../../ui/SchemaForm'
import { Switch } from '../../ui/Switch'
import { confirmDialog, choiceDialog } from '../../ui/Dialog'
import { Group } from './SettingsGroup'
import { ProviderCredentials, authSecretNames } from './ProviderCredentials'
import { awaitRemoteModelsSettled, RemoteModels } from './RemoteModels'
import { removalImpact } from './credentialUsage'
import {
  credentialCardDirty,
  credentialLabelChanged,
  mergeSettingEdits,
  providerDirty,
  sameSettings,
  type CredentialCardDraft,
} from './providerDirty'
import { credentialUsed, replaceWarning } from './credentialUsage'

/** 平台卡片的状态只表示本地配置与最近一次校验，不把填写密钥标成远端可用。多组时顺带显示当前组。 */
function providerState(
  p: ProviderInfo,
  check: { testing: boolean; failed: boolean },
): { label: string; tone: string } {
  // 从没配置过的平台写「未配置」，「已停用」只留给用户关掉的平台
  if (!p.configured) return { label: '未配置', tone: p.enabled ? 'ui-tag-warning' : '' }
  if (!p.enabled) return { label: '已停用', tone: '' }
  if (check.failed) return { label: '校验失败', tone: 'ui-tag-danger' }
  if (check.testing) return { label: '校验中', tone: '' }
  // 连接测试只做本地检查的平台（testScope 为 configuration）没验证过密钥，不能标成已连接
  const suffix = p.activeCredentialLabel ? ` · ${p.activeCredentialLabel}` : ''
  if (p.testScope === 'configuration') return { label: `已填写，未验证${suffix}`, tone: '' }
  // 目录在多组时带当前组标签；保存、删除、设为使用后 onSaved 会刷新目录
  return p.activeCredentialLabel
    ? { label: `已连接 · ${p.activeCredentialLabel}`, tone: 'ui-tag-success' }
    : { label: '已连接', tone: 'ui-tag-success' }
}

/** 推荐先接入的平台，设置和首次引导里都排在前面 */
export const RECOMMENDED = ['volc/ark', 'doubao/speech']
export const recommendedRank = (id: string) => {
  const i = RECOMMENDED.indexOf(id)
  return i === -1 ? RECOMMENDED.length : i
}

const hasSecrets = (card: { secrets?: Record<string, string> }) =>
  Object.keys(card.secrets ?? {}).length > 0

/** 还没保存过任何密钥组时，本地校验结果固定存这个键；请求里不会带它 */
const NO_CREDENTIAL = 'no-credential'

/** 一组密钥的校验状态：开始校验时置 testing，结束后按结果换成 ok / error */
interface CredentialCheck {
  status: 'testing' | 'ok' | 'error'
  message: string
  at: number
}

/** 单个平台：一张卡片（彩色图标、状态、启用开关、主操作），展开后是设置表单（由插件声明的 schema 生成）、密钥、校验 */
export function ProviderRow({
  provider,
  open,
  onToggleOpen,
  onSaved,
  enableOnSave = false,
  disabled = false,
  active = true,
}: {
  provider: ProviderInfo
  open: boolean
  onToggleOpen(): void
  onSaved(): void | Promise<void>
  /** 保存时顺带启用（首次启动引导里填完密钥就能用） */
  enableOnSave?: boolean
  disabled?: boolean
  active?: boolean
}) {
  const [{ config, settings }, setForm] = useState<{
    config: ProviderConfigView | null
    settings: Record<string, unknown>
  }>({ config: null, settings: {} })
  const setConfig = useCallback((next: ProviderConfigView) => {
    setForm((current) => ({
      config: next,
      settings: current.config
        ? mergeSettingEdits(current.config.settings, current.settings, next.settings)
        : next.settings,
    }))
  }, [])
  // 已保存组的草稿（键为组 id）：标签留空表示不修改，密钥留空表示不修改
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [groupSecrets, setGroupSecrets] = useState<Record<string, Record<string, string>>>({})
  // 没保存过的新卡；新平台没有任何组时预填一张「默认」
  const [drafts, setDrafts] = useState<CredentialCardDraft[]>([])
  const nextDraft = useRef(0)
  // 替换改成新组后要聚焦的草稿卡：渲染完成后把焦点交给它的标签输入
  const focusDraft = useRef<string | null>(null)
  const [status, setStatus] = useState<{ message: string; error?: boolean } | null>(null)
  // 校验结果按密钥组 id 存：备用组的结果不能改写当前组的状态徽章
  const [checks, setChecks] = useState<Record<string, CredentialCheck>>({})
  // 反馈区最近一次校验的组；别的组的历史结果留在 checks 里
  const [shownCheck, setShownCheck] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  // 收起就地输入的信号：global 用于保存成功，cards 只复位被迁移的组
  const [credentialReset, setCredentialReset] = useState<{
    global: number
    cards: Record<string, number>
  }>({ global: 0, cards: {} })
  const locked = busy || disabled
  const [configError, setConfigError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  // 未配置平台默认收起模型标签与「更多设置」，主流程只留密钥和保存并校验
  const [modelsOpen, setModelsOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const morePanel = useRef<HTMLDivElement>(null)
  // 保存时发现「更多设置」里的字段无效：先记下，展开后再聚焦
  const pendingInvalid = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!moreOpen || !pendingInvalid.current) return
    const target = pendingInvalid.current
    pendingInvalid.current = null
    target.focus()
    target.scrollIntoView({ block: 'nearest' })
  }, [moreOpen])
  const [numberEditing, setNumberEditing] = useState(false)
  const formFields = useRef<HTMLFieldSetElement>(null)
  const closedFeedback = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (active && !open && (busy || status?.error))
      closedFeedback.current?.scrollIntoView({ block: 'nearest' })
  }, [active, open, busy, status])
  /** 只清全局提示；各组的校验结果另存，只有配置保存改变或删除该组才失效 */
  const clearStatus = () => setStatus(null)

  // 展开时才读配置
  useEffect(() => {
    if (!active || !open || config) return
    let cancelled = false
    setConfigError(null)
    api.providerConfig(provider.id).then(
      (c) => {
        if (cancelled) return
        setConfig(c)
      },
      (err) => {
        if (!cancelled) setConfigError(`读取配置失败：${(err as Error).message}`)
      },
    )
    return () => {
      cancelled = true
    }
  }, [active, open, config, provider.id, loadAttempt, setConfig])

  // 新平台还没有任何组：预填一张「默认」卡，填完保存即创建第一组（服务端自动设为使用）
  useEffect(() => {
    if (!config || provider.secrets.length === 0 || (config.credentials?.length ?? 0) > 0) return
    setDrafts((current) => (current.length ? current : [seedDraft()]))
  }, [config, provider.secrets.length])

  const isSavedGroup = (key: string) => config?.credentials?.some((c) => c.id === key) ?? false

  /** 确认前重新读取配置：usage 随任务与音色变化，缓存可能是展开时的旧值；失败退回缓存值不阻断 */
  const refreshConfig = async (): Promise<ProviderConfigView | null> => {
    try {
      const next = await api.providerConfig(provider.id)
      // 只换服务端视图，不动 labels / groupSecrets / drafts：用户正在编辑的草稿保留
      setConfig(next)
      return next
    } catch {
      return null
    }
  }

  // 聚焦刚移入的草稿卡标签：卡片列表渲染完成后执行一次
  useEffect(() => {
    if (!focusDraft.current) return
    const input = formFields.current?.querySelector<HTMLInputElement>(
      `[data-credential="${focusDraft.current}"] input[type="text"]`,
    )
    if (input) {
      focusDraft.current = null
      input.focus()
    }
  })

  /** 新平台的预填卡：固定的临时键，同一时刻最多存在一张 */
  const seedDraft = (): CredentialCardDraft => ({
    key: 'draft-seed',
    label: '默认',
    secrets: {},
    baseline: '默认',
  })

  // 已保存组的卡：基线是已保存的标签，留空表示不修改
  const savedCards: CredentialCardDraft[] = (config?.credentials ?? []).map((c) => ({
    key: c.id,
    label: labels[c.id] ?? '',
    secrets: groupSecrets[c.id] ?? {},
    baseline: c.label,
  }))
  // 设置或数字没保存时，密钥卡的检查连接也得等：检查的是设置加密钥的整体配置
  const settingsDirty = numberEditing || !sameSettings(settings, config?.settings)

  const setCardLabel = (key: string, value: string) => {
    clearStatus()
    if (isSavedGroup(key)) setLabels({ ...labels, [key]: value })
    else setDrafts(drafts.map((d) => (d.key === key ? { ...d, label: value } : d)))
  }

  const setCardSecret = (key: string, name: string, value: string) => {
    clearStatus()
    if (isSavedGroup(key))
      setGroupSecrets({ ...groupSecrets, [key]: { ...groupSecrets[key], [name]: value } })
    else
      setDrafts(
        drafts.map((d) => (d.key === key ? { ...d, secrets: { ...d.secrets, [name]: value } } : d)),
      )
  }

  const addDraft = () => {
    clearStatus()
    setDrafts([...drafts, { key: `draft-${nextDraft.current++}`, label: '', secrets: {} }])
  }

  const discardDraft = (key: string) => {
    clearStatus()
    setDrafts((current) => {
      const rest = current.filter((d) => d.key !== key)
      // 移除后一个组都不剩：重新给出预填卡，保留新平台创建第一组的入口
      return rest.length || (config?.credentials?.length ?? 0) > 0 ? rest : [seedDraft()]
    })
  }

  /** 非空输入；已保存组留空表示不修改，不进请求 */
  const typedSecrets = (values: Record<string, string> = {}) =>
    Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''))

  /** 把已保存卡里刚输入的密钥移到新草稿卡（标签留空），原组保持不变：密钥输入清空，刚改的标签也退回 */
  const moveToDraft = (cards: CredentialCardDraft[]) => {
    const moved: CredentialCardDraft[] = []
    const movedFrom: string[] = []
    let secrets = groupSecrets
    let nextLabels = labels
    for (const card of cards) {
      const typed = typedSecrets(card.secrets)
      if (Object.keys(typed).length === 0) continue
      moved.push({ key: `draft-${nextDraft.current++}`, label: '', secrets: typed })
      movedFrom.push(card.key)
      secrets = { ...secrets, [card.key]: {} }
      nextLabels = { ...nextLabels, [card.key]: '' }
    }
    if (moved.length === 0) return
    focusDraft.current = moved[0]!.key
    setGroupSecrets(secrets)
    setLabels(nextLabels)
    setDrafts([...drafts, ...moved])
    // 只收起被迁移的组：其他组没保存的输入还留在原处，不能被一起藏起来
    setCredentialReset((current) => {
      const cards = { ...current.cards }
      for (const id of movedFrom) cards[id] = (cards[id] ?? 0) + 1
      return { ...current, cards }
    })
  }

  // 首次读取和保存回执都可能带 pending。配置被替换、开始新操作或离开时，不再使用旧轮询结果。
  const [pollFailed, setPollFailed] = useState(false)
  useEffect(() => {
    if (!active || !open || busy || !config?.remoteModelsPending) return
    setPollFailed(false)
    const controller = new AbortController()
    void awaitRemoteModelsSettled(provider.id, { signal: controller.signal })
      .then(async (latest) => {
        if (controller.signal.aborted) return
        if (!latest || latest.remoteModelsPending) {
          setPollFailed(true)
          return
        }
        setConfig(latest)
        await onSaved()
      })
      .catch(() => {
        if (!controller.signal.aborted) setPollFailed(true)
      })
    return () => controller.abort()
  }, [active, open, busy, config, provider.id, setConfig, onSaved])

  /** 未配置平台的主操作要用保存后实际生效的组去校验。 */
  const save = async (): Promise<ProviderConfigView | null> => {
    if (!config || locked || saving.current) return null
    // 必填标签或数字没填好时先聚焦问题输入，不发出请求
    const invalid = formFields.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
    if (invalid) {
      // 「更多设置」收起时内部字段仍挂着校验状态：先展开，再聚焦到出错的字段
      if (!moreOpen && morePanel.current?.contains(invalid)) {
        pendingInvalid.current = invalid
        setMoreOpen(true)
      } else {
        invalid.focus()
      }
      return null
    }
    // 预读和用户确认也属于本次保存，不能在等待期间再次提交或修改草稿。
    saving.current = true
    setBusy(true)
    try {
      // 只提交改过的标签与非空密钥，与脏检查共用同一判断；新卡作为 credentials.add 创建（改动过的预填卡也算）
      const update = savedCards.flatMap((card) => {
        const labelChanged = credentialLabelChanged(card)
        const secrets = typedSecrets(card.secrets)
        return labelChanged || Object.keys(secrets).length
          ? [
              {
                id: card.key,
                ...(labelChanged ? { label: card.label.trim() } : {}),
                ...(Object.keys(secrets).length ? { secrets } : {}),
              },
            ]
          : []
      })
      const add = drafts
        .filter((d) => d.baseline === undefined || credentialCardDirty(d))
        .map((d) => ({ label: d.label.trim(), secrets: typedSecrets(d.secrets) }))
      // 已保存组填了新密钥且名下还有任务或音色：替换前先确认；usage 取最新，缓存可能是展开时的旧值
      const view = (await refreshConfig()) ?? config
      const replacing = savedCards.filter(
        (card) =>
          Object.values(card.secrets).some((v) => v !== '') &&
          credentialUsed(
            view?.credentials?.find((c) => c.id === card.key)?.usage ?? { tasks: 0, voices: 0 },
          ),
      )
      if (replacing.length > 0) {
        const groups = replacing.map((card) => {
          const saved = view?.credentials?.find((c) => c.id === card.key)
          return { label: saved?.label ?? card.key, usage: saved?.usage ?? { tasks: 0, voices: 0 } }
        })
        const choice = await choiceDialog({
          title: '替换仍在使用的密钥？',
          message: replaceWarning(groups),
          confirmLabel: '仍然替换',
          alternateLabel: '改为添加新组',
          initialFocus: 'alternate',
        })
        if (!choice) return null
        // 改为添加新组：刚输入的密钥移到新草稿卡，原组保持不变，本次不保存
        if (choice === 'alternate') {
          clearStatus()
          moveToDraft(replacing)
          return null
        }
      }
      clearStatus()
      const merged = mergeSettingEdits(config.settings, settings, view.settings)
      const settingsChanged = !sameSettings(merged, view.settings)
      const next = await api.updateProviderConfig(provider.id, {
        // 第一次填好密钥就启用：填密钥就是为了用，不再要求回头找开关
        ...(enableOnSave ||
        (!provider.configured && !provider.enabled && [...update, ...add].some(hasSecrets))
          ? { enabled: true }
          : {}),
        ...(settingsChanged ? { settings: merged } : {}),
        ...(update.length || add.length
          ? {
              credentials: {
                ...(update.length ? { update } : {}),
                ...(add.length ? { add } : {}),
              },
            }
          : {}),
      })
      setForm({ config: next, settings: next.settings })
      setLabels({})
      setGroupSecrets({})
      setDrafts([])
      // 保存成功：所有卡片的就地输入一起收起
      setCredentialReset((current) => ({ global: current.global + 1, cards: {} }))
      setNumberEditing(false)
      setShownCheck(null)
      // 平台设置被保存改变影响所有组；只改某一组的密钥就只清那一组。标签改动不影响校验结果。
      const changedSecrets = update
        .filter((item) => item.secrets && Object.keys(item.secrets).length > 0)
        .map((item) => item.id)
      setChecks((current) => {
        if (settingsChanged) return {}
        if (changedSecrets.length === 0) return current
        const nextChecks = { ...current }
        for (const id of changedSecrets) delete nextChecks[id]
        return nextChecks
      })
      setStatus({ message: '已保存' })
      await onSaved()
      return next
    } catch (err) {
      setStatus({ message: `保存失败：${(err as Error).message}`, error: true })
      return null
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const setEnabled = async (enabled: boolean) => {
    setBusy(true)
    clearStatus()
    try {
      const next = await api.updateProviderConfig(provider.id, { enabled })
      if (config) setConfig(next)
      await onSaved()
    } catch (err) {
      setStatus({ message: `保存失败：${(err as Error).message}`, error: true })
    } finally {
      setBusy(false)
    }
  }

  /** 设为使用是即时操作：单独保存 activeCredential，不牵动其他草稿 */
  const useCredential = async (key: string) => {
    setBusy(true)
    clearStatus()
    try {
      const next = await api.updateProviderConfig(provider.id, { activeCredential: key })
      setConfig(next)
      await onSaved()
    } catch (err) {
      setStatus({ message: `保存失败：${(err as Error).message}`, error: true })
    } finally {
      setBusy(false)
    }
  }

  /** 删除已保存的组也是即时操作；删当前组时服务端会改用剩下的第一组 */
  const removeCredential = async (key: string) => {
    if (!config) return
    // 确认文案用最新 usage：缓存可能是展开时的旧值，新产生的任务与音色也算
    const view = (await refreshConfig()) ?? config
    const groups = view.credentials ?? []
    const target = groups.find((c) => c.id === key)
    if (!target) return
    const rest = groups.filter((c) => c.id !== key)
    const switching = view.activeCredential === key && rest.length > 0
    // 名下还有未取回的结果或音色时先说清后果；正在使用的组顺带说明会切到哪一组
    const notes = [
      removalImpact(target.usage),
      switching ? `这一组正在使用，删除后会改用「${rest[0]!.label}」的密钥。` : '',
    ].filter(Boolean)
    const ok = await confirmDialog({
      title: `删除密钥组「${target.label}」？`,
      message: notes.length > 0 ? notes.join('') : undefined,
      confirmLabel: '删除',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    clearStatus()
    try {
      const next = await api.updateProviderConfig(provider.id, { credentials: { remove: [key] } })
      setConfig(next)
      const keep = <T,>(current: Record<string, T>) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => id !== key)) as Record<
          string,
          T
        >
      setLabels((current) => keep(current))
      setGroupSecrets((current) => keep(current))
      // 删掉的组不再保留校验结果
      setChecks((current) => keep(current))
      setShownCheck((current) => (current === key ? null : current))
      await onSaved()
    } catch (err) {
      setStatus({ message: `保存失败：${(err as Error).message}`, error: true })
    } finally {
      setBusy(false)
    }
  }

  /**
   * 跑一次校验：开始就把这一组置为 testing 并顶掉旧结果；请求本身出错也记成这一组的 error。
   * storeKey 是本地结果的归属（没有实际组时用固定占位），请求带不带 credential 由调用方决定。
   */
  const checkCredential = async (storeKey: string, request: () => Promise<ProviderTestResult>) => {
    clearStatus()
    setShownCheck(storeKey)
    setChecks((current) => ({
      ...current,
      [storeKey]: { status: 'testing', message: '正在校验…', at: Date.now() },
    }))
    setBusy(true)
    try {
      const result = await request()
      setChecks((current) => ({
        ...current,
        [storeKey]: {
          status: result.ok ? 'ok' : 'error',
          message: result.ok
            ? (result.message ?? '检查完成；尚未验证具体模型、资源权限或余额')
            : `检查失败：${result.message ?? '未知错误'}`,
          at: Date.now(),
        },
      }))
    } catch (err) {
      // 传输失败没有服务端检查结果，不能伪造 scope 或完成时间，但错误属于这一组
      setChecks((current) => ({
        ...current,
        [storeKey]: {
          status: 'error',
          message: `检查请求失败：${(err as Error).message}`,
          at: Date.now(),
        },
      }))
    } finally {
      setBusy(false)
    }
  }

  /** 卡片上的重新校验：显式指定这一组的 id，请求也带它 */
  const testCard = (key: string) => checkCredential(key, () => api.testProvider(provider.id, key))

  /**
   * 行级测试连接：有实际组就查那一组；没有组（全新平台、密钥可选的平台）时
   * 请求不带 credential，只检查平台配置，本地结果存到固定键。
   */
  const runTest = () => {
    const credential = config?.activeCredential ?? null
    return checkCredential(credential ?? NO_CREDENTIAL, () =>
      api.testProvider(provider.id, credential ?? undefined),
    )
  }

  /** 未配置平台的主操作：保存后用返回的最新配置里实际生效的组去校验 */
  const saveAndTest = async () => {
    const latest = await save()
    if (!latest) return
    const credential = latest.activeCredential ?? null
    await checkCredential(credential ?? NO_CREDENTIAL, () =>
      api.testProvider(provider.id, credential ?? undefined),
    )
  }

  // 徽章只看当前生效组的校验结果，和行级校验用同一个本地键：
  // 没有实际密钥组时也取固定占位，不能让无组的失败结果被忽略
  const activeCheck = checks[config?.activeCredential ?? NO_CREDENTIAL]
  const state = providerState(provider, {
    testing: activeCheck?.status === 'testing',
    failed: activeCheck?.status === 'error',
  })
  const bodyId = `provider-${provider.id}`
  const dirty = providerDirty(settings, config?.settings, [...savedCards, ...drafts], numberEditing)
  const shown = shownCheck ? checks[shownCheck] : undefined
  // 保存/删除这类全局错误优先显示；否则显示最近一次校验那一组的最新状态
  const feedback = status?.error
    ? status
    : shown
      ? { message: shown.message, error: shown.status === 'error' }
      : status
  const modelTags = (
    <div className="flex flex-wrap gap-1">
      {provider.models.map((m) => (
        <span key={m.id} className="ui-tag max-w-full" title={m.id}>
          <span className="min-w-0 truncate">
            {m.title}
            {m.agentOnly && ' · 仅内置 Agent'}
            {m.deprecated && ' · 已弃用'}
            {m.remote === 'unlisted' && ' · 未在远端列表'}
          </span>
        </span>
      ))}
    </div>
  )
  // 「更多设置」只在确实有可选密钥或平台设置时出现
  const authNames = authSecretNames(provider)
  const hasMore =
    provider.secrets.some((s) => !authNames.has(s.name)) ||
    Object.keys(
      (provider.settingsSchema as { properties?: Record<string, unknown> }).properties ?? {},
    ).length > 0
  const schemaForm = (
    <SchemaForm
      schema={provider.settingsSchema as ObjectSchema}
      value={settings}
      onNumberEdit={() => {
        clearStatus()
        setNumberEditing(true)
      }}
      onNumberEditEnd={() => {
        // 数字输入不合法、草稿已退回原值：这里没有未保存的改动，
        // 要把「正在编辑」收尾，否则检查按钮会被永久禁用。
        setNumberEditing(false)
      }}
      onChange={(next) => {
        clearStatus()
        setNumberEditing(false)
        setForm((current) => ({ ...current, settings: next }))
      }}
    />
  )
  const credentialsForm = (secretFilter: 'all' | 'required' | 'optional') => (
    <ProviderCredentials
      provider={provider}
      config={config!}
      labels={labels}
      groupSecrets={groupSecrets}
      drafts={drafts}
      settingsDirty={settingsDirty}
      onLabel={setCardLabel}
      onSecret={setCardSecret}
      onUse={(key) => void useCredential(key)}
      onRemove={(key) => void removeCredential(key)}
      onDiscard={discardDraft}
      onTest={(key) => void testCard(key)}
      onAdd={addDraft}
      onSubmit={() => void (provider.configured ? save() : saveAndTest())}
      resetSignal={credentialReset}
      secretFilter={secretFilter}
    />
  )
  const feedbackLine = (
    <span
      className={`mr-auto text-xs ${feedback?.error ? 'text-danger' : 'text-ink-muted'}`}
      role={feedback?.error ? 'alert' : 'status'}
    >
      {busy ? '处理中…' : feedback?.message}
    </span>
  )
  /** 数字输入不合法时按钮点击先收尾，和字段失焦一致 */
  const blurBadNumber = (event: { button: number; preventDefault(): void }) => {
    if (event.button !== 0) return
    const input = formFields.current?.querySelector<HTMLInputElement>('input[type="number"]:focus')
    if (input?.validity.badInput) {
      event.preventDefault()
      input.blur()
      input.focus()
    }
  }
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {feedbackLine}
      <Button
        disabled={locked || dirty}
        aria-describedby={dirty ? `${bodyId}-unsaved` : undefined}
        onClick={() => void runTest()}
        variant="secondary"
      >
        校验连接
      </Button>
      <Button
        disabled={locked}
        onPointerDown={blurBadNumber}
        onClick={() => save()}
        variant="primary"
      >
        保存
      </Button>
    </div>
  )
  // 未配置时还没有可校验的已保存配置：只留「保存并校验」和弱化的「仅保存」
  const unconfiguredActions = (
    <div className="flex flex-wrap items-center gap-2">
      {feedbackLine}
      <Button disabled={locked} onClick={() => save()} variant="quiet" className="hover:bg-hover">
        仅保存
      </Button>
      <Button
        disabled={locked}
        onPointerDown={blurBadNumber}
        onClick={() => saveAndTest()}
        variant="primary"
      >
        保存并校验
      </Button>
    </div>
  )
  const dirtyNote = dirty && (
    <p id={`${bodyId}-unsaved`} className="text-xs text-ink-muted">
      修改尚未保存，请先保存再校验连接。
    </p>
  )

  return (
    <li
      className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-3 rounded-xl bg-surface px-4 py-3 ring-1 ring-line"
      data-provider={provider.id}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggleOpen}
        className="col-span-3 grid min-w-0 grid-cols-subgrid items-start gap-x-3 text-left"
      >
        <ProviderIcon provider={provider.id} size={28} />
        <span className="min-w-0 flex-1">
          <span className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium break-words">{provider.title}</span>
            <span
              className={`ui-tag ${state.tone}`}
              title={
                provider.testScope === 'configuration'
                  ? '第一次生成时才会验证密钥'
                  : '本地配置状态不代表具体模型权限或余额'
              }
            >
              {state.label}
            </span>
          </span>
          <span className="block line-clamp-2 text-xs text-ink-subtle" title={provider.description}>
            {provider.description ?? `${provider.models.length} 个模型`}
          </span>
        </span>
        {/* 右侧主操作跟着标题一起可点：未配置先给配置入口，配置好后改成管理 */}
        <span
          aria-hidden="true"
          className={`ui-btn ui-btn-xs min-w-20 flex-none justify-center ${open ? 'ui-btn-quiet' : 'ui-btn-secondary'}`}
        >
          {open ? '收起' : provider.configured ? '管理' : '配置密钥'}
        </span>
      </button>
      {/* 开关与首行的按钮同高居中，描述换行时仍对齐标题行 */}
      <span className="flex h-6 items-center self-start">
        <Switch
          checked={provider.enabled}
          disabled={locked}
          label={`启用 ${provider.title}`}
          onChange={setEnabled}
        />
      </span>
      {!open && (busy || status?.error) && (
        <p
          ref={closedFeedback}
          className={`col-span-3 col-start-2 mt-2 text-xs ${busy ? 'text-ink-muted' : 'text-danger'}`}
          role={busy ? 'status' : 'alert'}
        >
          {busy ? '处理中…' : status?.message}
        </p>
      )}
      <div hidden={!open} className="col-span-3 col-start-2">
        <div id={bodyId} className="flex min-w-0 flex-col gap-4 pt-4">
          {!config ? (
            <div className="flex flex-col gap-2">
              <p
                className={configError ? 'text-xs text-danger' : 'text-xs text-ink-subtle'}
                role={configError ? 'alert' : 'status'}
              >
                {configError ?? '读取中…'}
              </p>
              {configError && (
                <Button
                  variant="secondary"
                  className="self-start"
                  onClick={() => setLoadAttempt((attempt) => attempt + 1)}
                >
                  重试读取配置
                </Button>
              )}
            </div>
          ) : provider.configured ? (
            <>
              {provider.models.length > 0 && modelTags}
              <RemoteModels
                unmatched={config.unmatchedModels}
                onConfigReload={() => refreshConfig()}
                provider={provider}
                pending={config.remoteModelsPending && !pollFailed}
                onRefreshed={onSaved}
                disabled={locked}
              />
              {config.remoteModelsPending && pollFailed && (
                <p role="alert" className="text-xs text-danger">
                  暂时无法确认模型列表是否更新，请手动刷新。
                </p>
              )}
              <fieldset
                ref={formFields}
                disabled={locked}
                className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0"
              >
                {credentialsForm('all')}
                {schemaForm}
              </fieldset>
              {actions}
              {dirtyNote}
            </>
          ) : (
            <>
              {provider.models.length > 0 && (
                <div className="flex flex-col gap-tight">
                  <Button
                    aria-expanded={modelsOpen}
                    onClick={() => setModelsOpen((current) => !current)}
                    variant="quiet"
                    size="xs"
                    className="-ml-2 self-start hover:bg-hover"
                  >
                    {provider.models.length} 个模型 · {modelsOpen ? '收起' : '展开'}
                  </Button>
                  {modelsOpen && modelTags}
                </div>
              )}
              <fieldset
                ref={formFields}
                disabled={locked}
                className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0"
              >
                {credentialsForm('required')}
                {/* 折叠入口在必填密钥下方、主操作上方：展开后填完再统一保存 */}
                {hasMore && (
                  <div className="flex flex-col gap-3">
                    <Button
                      aria-expanded={moreOpen}
                      onClick={() => setMoreOpen((current) => !current)}
                      variant="quiet"
                      size="xs"
                      className="-ml-2 self-start hover:bg-hover"
                    >
                      更多设置
                    </Button>
                    {/* 收起用 hidden 隐藏而不卸载：数字输入的校验状态要保留到保存时 */}
                    <div ref={morePanel} hidden={!moreOpen} className="flex flex-col gap-3">
                      {credentialsForm('optional')}
                      {schemaForm}
                    </div>
                  </div>
                )}
                {unconfiguredActions}
              </fieldset>
              {dirtyNote}
            </>
          )}
        </div>
      </div>
    </li>
  )
}

/** 平台目录的读取与恢复区域，保留最后读取的数据和未保存表单。 */
export function ProviderSettings({
  catalog,
  catalogError,
  load,
  openProvider,
  onToggleOpen,
  active = true,
}: {
  catalog: Catalog | null
  catalogError: string | null
  load(): Promise<void>
  openProvider: string | null
  onToggleOpen(id: string): void
  active?: boolean
}) {
  const [updatingCatalog, setUpdatingCatalog] = useState(false)
  const catalogFeedback = useRef<HTMLDivElement>(null)
  const providersBlocked = !!catalogError || updatingCatalog
  useEffect(() => {
    if (active && catalogError) catalogFeedback.current?.scrollIntoView({ block: 'nearest' })
  }, [active, catalogError])
  const retryCatalog = async () => {
    setUpdatingCatalog(true)
    try {
      await load()
    } finally {
      setUpdatingCatalog(false)
    }
  }
  // 顺序在打开设置时定下：填好密钥后平台状态会变，但正在编辑的卡片不能跟着换位置
  const order = useRef<string[]>([])
  const inOrder = (providers: ProviderInfo[]) => {
    const added = providers
      .filter((p) => !order.current.includes(p.id))
      .sort(
        (a, b) =>
          Number(b.enabled && b.configured) - Number(a.enabled && a.configured) ||
          recommendedRank(a.id) - recommendedRank(b.id) ||
          Number(b.configured) - Number(a.configured),
      )
    order.current.push(...added.map((p) => p.id))
    return [...providers].sort((a, b) => order.current.indexOf(a.id) - order.current.indexOf(b.id))
  }
  const connected = (catalog?.providers ?? []).filter((p) => p.enabled && p.configured).length
  return (
    <div className="flex flex-col gap-6">
      {catalogError && (
        <div ref={catalogFeedback} className="flex flex-col gap-2">
          <p role="alert" className="text-sm text-danger">
            平台目录更新失败：{catalogError}
          </p>
          {catalog && (
            <p className="text-xs text-ink-muted">当前显示上次读取的目录；已完成的保存无需重复。</p>
          )}
          <Button
            variant="secondary"
            className="self-start"
            disabled={updatingCatalog}
            onClick={() => void retryCatalog()}
          >
            {updatingCatalog ? '正在更新平台目录…' : '重试更新平台目录'}
          </Button>
        </div>
      )}
      {!catalog && !catalogError && (
        <p role="status" className="text-sm text-ink-subtle">
          读取模型平台…
        </p>
      )}
      {catalog && (
        <Group title="默认模型" hint="新建节点时写进节点的模型；已有的节点不受影响，节点上可以另选">
          <DefaultModels catalog={catalog} onSaved={load} disabled={providersBlocked} />
        </Group>
      )}
      {catalog && (
        <Group
          title="已安装的平台"
          hint={`填好密钥并启用后，节点里才能选到这个平台的模型。已连接 ${connected} / 共 ${catalog.providers.length} 个平台`}
        >
          {catalog.providers.length === 0 ? (
            <p className="text-sm text-ink-subtle">还没有安装模型平台插件。</p>
          ) : (
            <>
              <ul aria-label="平台" className="flex flex-col gap-2">
                {inOrder(catalog.providers).map((p) => (
                  <ProviderRow
                    key={p.id}
                    provider={p}
                    open={openProvider === p.id}
                    onToggleOpen={() => onToggleOpen(p.id)}
                    onSaved={load}
                    disabled={providersBlocked}
                    active={active}
                  />
                ))}
              </ul>
            </>
          )}
        </Group>
      )}
    </div>
  )
}

/** 默认模型：每种能力一项，只列已启用且填好密钥的平台的模型 */
function DefaultModels({
  catalog,
  onSaved,
  disabled = false,
}: {
  catalog: Catalog
  onSaved(): void | Promise<void>
  disabled?: boolean
}) {
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(new Set<Capability>())
  const [saving, setSaving] = useState<Capability[]>([])
  const ready = catalog.providers.filter((p) => p.enabled && p.configured)
  const rows = CAPABILITY_ORDER.map((cap) => ({
    cap,
    options: ready.flatMap((p) =>
      p.models
        .filter((m) => !m.agentOnly && !m.deprecated && m.capabilities.includes(cap))
        .map((m) => ({
          value: `${p.id}:${m.id}`,
          // 只有一个平台可选时不必每行重复平台名
          label: ready.length > 1 ? `${p.title} · ${m.title ?? m.id}` : (m.title ?? m.id),
          icon: <ProviderIcon provider={p.id} />,
        })),
    ),
  })).filter((r) => r.options.length > 0)
  if (rows.length === 0)
    return <p className="text-sm text-ink-subtle">先在下面启用平台并填好密钥。</p>
  const save = async (capability: Capability, model: string) => {
    if (disabled || inFlight.current.has(capability)) return
    inFlight.current.add(capability)
    setSaving([...inFlight.current])
    setError(null)
    try {
      await api.setDefaultModel({ capability, model })
      await onSaved()
    } catch (err) {
      setError(`保存失败：${(err as Error).message}`)
    } finally {
      inFlight.current.delete(capability)
      setSaving([...inFlight.current])
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <ul className="grid gap-x-section gap-y-related compact:grid-cols-2">
        {rows.map((r) => (
          <li key={r.cap} className="flex min-w-0 items-center gap-related">
            <span className="w-16 flex-none text-sm text-ink-muted">{capabilityLabel(r.cap)}</span>
            <Select
              disabled={disabled || saving.includes(r.cap)}
              aria-label={`默认${capabilityLabel(r.cap)}模型`}
              value={catalog.defaultModels[r.cap] ?? ''}
              options={r.options}
              onChange={(v) => void save(r.cap, v)}
              className="min-w-0 flex-1"
            />
          </li>
        ))}
      </ul>
      {saving.map((capability) => (
        <p key={capability} role="status" className="text-xs text-ink-muted">
          正在保存{capabilityLabel(capability)}默认模型…
        </p>
      ))}
      {error && (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

/** 默认模型的列出顺序 */
const CAPABILITY_ORDER: Capability[] = [
  'text.chat',
  'image.generate',
  'image.edit',
  'video.generate',
  'audio.speech',
  'audio.music',
  'audio.sfx',
  'audio.transcribe',
]
