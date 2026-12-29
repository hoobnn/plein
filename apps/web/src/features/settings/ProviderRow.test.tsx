// @vitest-environment happy-dom
import type { ProviderConfigView, ProviderInfo, ProviderTestResult } from '@plein/protocol'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vite-plus/test'
import { mockFetch } from '../../testing/fetch'
import { act, fireEvent, renderApp, screen, waitFor, within } from '../../testing/render'
import { ProviderRow } from './ProviderSettings'

const provider: ProviderInfo = {
  id: 'plein/mock',
  plugin: 'plein/mock',
  title: 'Mock（开发测试用）',
  description: '不联网的假平台',
  enabled: true,
  configured: false,
  credentialCount: 0,
  testScope: 'connection',
  settingsSchema: {
    type: 'object',
    properties: {
      latencyMs: {
        type: 'integer',
        title: '模拟耗时（毫秒）',
        minimum: 0,
        maximum: 60_000,
        default: 0,
      },
      queueMs: {
        type: 'integer',
        title: '其中平台排队（毫秒）',
        minimum: 0,
        maximum: 60_000,
        default: 0,
      },
      latencyPreset: {
        type: 'integer',
        title: '耗时档位',
        enum: [0, 100],
        default: 0,
      },
      failWith: {
        type: 'string',
        title: '模拟错误',
        enum: ['none', 'auth', 'rate_limit'],
        default: 'none',
      },
    },
  },
  /* 测试里把 mock 的密钥当作必填：真实 mock 的密钥是可选的，可选/组合鉴权另有专项用例 */
  secrets: [{ name: 'MOCK_API_KEY', title: 'API Key', required: true, help: 'mock 不校验密钥' }],
  models: [{ id: 'chat', title: 'Mock 对话', capabilities: ['text.chat'] }],
}

/** 组合鉴权平台：API Key 或 APP ID + Access Key 任选一组，另有完全不参与鉴权的可选密钥 */
const alternativeAuth: ProviderInfo = {
  ...provider,
  id: 'plein/alternative',
  title: '组合鉴权平台',
  configured: false,
  secrets: [
    { name: 'ALT_API_KEY', title: 'API Key', required: false },
    { name: 'ALT_APP_ID', title: 'APP ID', required: false },
    { name: 'ALT_ACCESS_KEY', title: 'Access Key', required: false },
    { name: 'ALT_BUCKET', title: '存储桶' },
  ],
  credentialAlternatives: [['ALT_API_KEY'], ['ALT_APP_ID', 'ALT_ACCESS_KEY']],
}

/** 平台配置视图：服务端只回报已保存的设置与密钥是否填写 */
const mockView = (
  settings: Record<string, unknown> = { latencyMs: 0, queueMs: 0, failWith: 'none' },
): ProviderConfigView => ({
  enabled: true,
  settings,
  secrets: {},
  credentials: [],
  activeCredential: null,
})

/** 已保存的密钥组：服务端只回报标签与密钥是否已填写 */
const credential = (
  id: string,
  label: string,
  filled = false,
): ProviderConfigView['credentials'][number] => ({
  id,
  label,
  secrets: { MOCK_API_KEY: filled },
  secretHints: filled ? { MOCK_API_KEY: 'sk-••••••a1b2' } : {},
  configured: filled,
  usage: { tasks: 0, voices: 0 },
})

/** 带密钥组的配置视图：settings 默认与 mock 平台的已保存值一致 */
const credView = (
  credentials: ProviderConfigView['credentials'],
  activeCredential: string | null,
): ProviderConfigView => ({
  enabled: true,
  settings: { latencyMs: 0, queueMs: 0, latencyPreset: 0, failWith: 'none' },
  secrets: {},
  credentials,
  activeCredential,
})

const testOk: ProviderTestResult = {
  ok: true,
  scope: 'connection',
  modelAccess: 'unverified',
  checkedAt: 1,
  message: '连接检查通过；尚未验证具体模型、资源权限或余额',
}

/** 已配置好的平台：密钥组的用例都用它，摘要才能显示组标签 */
const configuredProvider: ProviderInfo = {
  ...provider,
  configured: true,
  credentialCount: 2,
  activeCredentialLabel: '个人',
}

interface Handlers {
  get?(request: Request): Response | Promise<Response>
  put?(request: Request): Response | Promise<Response>
  test?(request: Request): Response | Promise<Response>
  refresh?(): Response
}

/** 平台行：展开后读配置、保存与检查都走真实 api client */
function renderRow(
  handlers: Handlers = {},
  {
    row = provider,
    settings = { latencyMs: 0, queueMs: 0, latencyPreset: 0, failWith: 'none' },
    onSaved = () => {},
    view,
  }: {
    row?: ProviderInfo
    settings?: Record<string, unknown>
    onSaved?(): void
    /** 替换默认的配置视图（带密钥组时用） */
    view?: ProviderConfigView
  } = {},
) {
  const configPath = `/api/providers/${row.id}/config`
  const testPath = `/api/providers/${row.id}/test`
  const current = (): ProviderConfigView => view ?? mockView(settings)
  const fetch = mockFetch(async (request) => {
    const path = new URL(request.url).pathname
    if (path === configPath)
      return request.method === 'GET'
        ? (handlers.get?.(request) ?? Response.json(current()))
        : (handlers.put?.(request) ?? Response.json(current()))
    if (path === testPath) return handlers.test?.(request) ?? Response.json(testOk)
    if (path === '/api/providers/' + row.id + '/remote-models/refresh') return handlers.refresh?.()
    return undefined
  })
  function Harness() {
    const [open, setOpen] = useState(true)
    return (
      <ul>
        <ProviderRow
          provider={row}
          open={open}
          onToggleOpen={() => setOpen(!open)}
          onSaved={onSaved}
        />
      </ul>
    )
  }
  const { user } = renderApp(<Harness />)
  return { user, fetch }
}

/** 平台配置写入次数：用来证明恢复流程不重复保存 */
function writes(fetch: ReturnType<typeof mockFetch>) {
  return fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')
}

const latency = () => screen.getByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
const secret = () => screen.getByLabelText(/API Key/)
/** 卡片头部的展开按钮：按 aria-controls 找，避免和「更多设置」的按钮混淆 */
const toggle = () =>
  document.querySelector<HTMLButtonElement>('button[aria-controls^="provider-"]')!

/** 未配置平台的设置默认收在「更多设置」里：要用里面的字段就显式展开 */
async function openMore(user: ReturnType<typeof renderRow>['user']) {
  const more = await screen.findByRole('button', { name: '更多设置' })
  if (more.getAttribute('aria-expanded') === 'false') await user.click(more)
}

/** 密钥区里指定组（组 id，或 'draft' 表示最后一张草稿卡）的查询范围 */
const card = (id: string) => {
  const list = screen.getByRole('list', { name: '密钥组' })
  const item =
    id === 'draft'
      ? [...list.querySelectorAll('li')].at(-1)
      : [...list.querySelectorAll('li')].find((li) => li.getAttribute('data-credential') === id)
  return within(item!)
}

describe('平台配置读取', () => {
  it('后台轮询超时后可以手动刷新，成功后清除超时提示并展示新结果', async () => {
    vi.useFakeTimers()
    let pending = true
    const { user } = renderRow(
      {
        get: () =>
          Response.json({
            ...mockView(),
            remoteModelsPending: pending,
            unmatchedModels: pending ? [] : ['手动刷新结果'],
          }),
        refresh: () => {
          pending = false
          return Response.json({ fetchedAt: Date.now(), status: 'fresh' })
        },
      },
      { row: { ...configuredProvider, supportsRemoteModels: true } },
    )
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: '刷新模型列表' })
    expect(button.disabled).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120000)
    })
    expect(screen.getByRole('alert').textContent).toContain('请手动刷新')
    expect(button.disabled).toBe(false)
    await user.click(button)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(document.querySelector('details li')?.textContent).toBe('手动刷新结果')
  })

  it('重新打开时首个视图仍在拉取，轮询完成后更新目录并恢复手动刷新', async () => {
    let reads = 0
    let reloads = 0
    const { user } = renderRow(
      {
        get: () =>
          Response.json({
            ...mockView(),
            remoteModelsPending: ++reads === 1,
            unmatchedModels: reads === 1 ? [] : ['最新模型'],
          }),
      },
      {
        row: { ...configuredProvider, supportsRemoteModels: true },
        onSaved: () => {
          reloads++
        },
      },
    )
    const refresh = await screen.findByRole<HTMLButtonElement>('button', { name: '刷新模型列表' })
    expect(refresh.disabled).toBe(true)
    await user.click(toggle())
    await user.click(toggle())
    await waitFor(() => expect(refresh.disabled).toBe(false), { timeout: 4000 })
    expect(document.querySelector('details li')?.textContent).toBe('最新模型')
    expect(reads).toBe(2)
    expect(reloads).toBe(1)
  })

  it('读取失败可在展开行内重试，成功后显示真实配置', async () => {
    let failing = true
    const { user } = renderRow({
      get: () =>
        failing
          ? Response.json({ error: 'test_failure', message: '配置暂不可用' }, { status: 503 })
          : Response.json(mockView()),
    })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('读取配置失败：配置暂不可用')

    await user.click(screen.getByRole('button', { name: '重试读取配置' }))
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBe(1))
    failing = false
    await user.click(screen.getByRole('button', { name: '重试读取配置' }))
    await openMore(user)
    expect(
      (await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })).value,
    ).toBe('0')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试读取配置' })).toBeNull()
  })

  it('折叠前发出的读取迟到时不能覆盖重开后的真实配置', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let late = false
    const { user } = renderRow({
      get: async () => {
        const value = late ? 987 : 0
        if (!late) await gate
        return Response.json(mockView({ latencyMs: value }))
      },
    })
    // 第一次读取还在路上：折叠后重开，读到的是新的真实配置
    await user.click(toggle())
    late = true
    await user.click(toggle())
    await openMore(user)
    expect(
      (await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })).value,
    ).toBe('987')
    // 迟到的旧应答到达后不能改写已经显示的真实配置
    release()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(latency().value).toBe('987')
  })
})

describe('平台保存与检查', () => {
  it('预读配置期间锁定表单，同帧连点只发一次保存', async () => {
    let reads = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { user, fetch } = renderRow({
      get: async () => {
        if (++reads > 1) await gate
        return Response.json(mockView())
      },
    })
    const input = await screen.findByLabelText<HTMLInputElement>(/API Key/)
    await user.type(input, 'placeholder')
    const save = screen.getByRole('button', { name: '仅保存' })
    act(() => {
      fireEvent.click(save)
      fireEvent.click(save)
    })
    await waitFor(() => expect(reads).toBe(2))
    expect(input.closest('fieldset')?.disabled).toBe(true)
    await user.type(input, '-new')
    expect(input.value).toBe('placeholder')
    expect(writes(fetch)).toHaveLength(0)
    release()
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    expect(writes(fetch)).toHaveLength(1)
    expect(secret().closest('fieldset')?.disabled).toBe(false)
  })

  it('检查成功后保存失败仍显示错误，重试保存真实写入', async () => {
    let failing = true
    const { user, fetch } = renderRow(
      {
        put: async (request) =>
          failing
            ? Response.json({ error: 'test_failure', message: '保存暂不可用' }, { status: 503 })
            : Response.json(mockView((await request.json()).settings)),
      },
      { row: { ...provider, configured: true } },
    )
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    await user.click(screen.getByRole('button', { name: '校验连接' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('连接检查通过'))

    fireEvent.change(latency(), { target: { value: '321' } })
    fireEvent.focusOut(latency())
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('保存失败：保存暂不可用'),
    )
    expect(latency().value).toBe('321')

    failing = false
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    expect(writes(fetch)).toHaveLength(2)
    expect(JSON.parse(writes(fetch)[1]![1]!.body as string).settings.latencyMs).toBe(321)
  })

  it('未保存的修改不消除旧检查结果，但保存前不能再次检查', async () => {
    const { user } = renderRow(
      {
        test: () =>
          Response.json({
            ok: false,
            scope: 'connection',
            modelAccess: 'unverified',
            checkedAt: 1,
            code: 'auth',
            message: '模拟：密钥无效',
          }),
      },
      { row: { ...provider, configured: true } },
    )
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    await user.click(screen.getByRole('button', { name: '校验连接' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('检查失败：模拟：密钥无效'),
    )

    // 只改草稿、还没保存：已有结果仍对应当前已保存的配置，先留着
    await user.type(secret(), 'placeholder-key')
    expect(screen.getByText('检查失败：模拟：密钥无效')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '校验连接' }).disabled).toBe(true)
    expect(screen.getByText('修改尚未保存，请先保存再校验连接。')).toBeTruthy()
  })

  it('保存等待期间冻结输入，保存完成后才检查实际保存的配置', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { user, fetch } = renderRow(
      {
        put: async (request) => {
          await gate
          return Response.json(mockView((await request.json()).settings))
        },
      },
      { row: { ...provider, configured: true } },
    )
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    fireEvent.change(latency(), { target: { value: '456' } })
    fireEvent.focusOut(latency())
    await user.type(secret(), 'placeholder-key')

    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('处理中'))
    expect(latency().closest('fieldset')?.disabled).toBe(true)
    expect(secret().closest('fieldset')?.disabled).toBe(true)
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: /^(保存|仅保存)$/ }).disabled,
    ).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '校验连接' }).disabled).toBe(true)

    release()
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    expect(secret().getAttribute('value')).toBe('')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '校验连接' }).disabled).toBe(false)
    await user.click(screen.getByRole('button', { name: '校验连接' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('连接检查通过'))
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('没有密钥组时行级校验的请求体不带 credential，仍能检查平台配置', async () => {
    const bodies: unknown[] = []
    const { user } = renderRow(
      {
        test: async (request) => {
          bodies.push(await request.json())
          return Response.json(testOk)
        },
      },
      { row: { ...provider, configured: true } },
    )
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    await user.click(screen.getByRole('button', { name: '校验连接' }))
    await waitFor(() => expect(bodies).toEqual([{}]))
    expect(screen.getByRole('status').textContent).toContain('连接检查通过')
  })

  it('没有密钥组时校验失败也会更新平台状态徽章', async () => {
    // 密钥可选、还没保存过任何组的平台：已启用且配置合法，但没有组 id
    const noGroups = { ...provider, configured: true, credentialCount: 0 }
    const { user } = renderRow(
      {
        test: () =>
          Response.json({
            ok: false,
            scope: 'connection',
            modelAccess: 'unverified',
            checkedAt: 1,
            code: 'auth',
            message: '密钥无效',
          }),
      },
      { row: noGroups, view: credView([], null) },
    )
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    expect(screen.getByText('已连接')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '校验连接' }))
    await waitFor(() => expect(screen.getByText('校验失败')).toBeTruthy())
    expect(screen.queryByText('已连接')).toBeNull()
  })

  it('检查请求传输失败与服务端检查结果分开显示', async () => {
    const { user } = renderRow(
      {
        test: () =>
          Response.json({ error: 'unavailable', message: '检查服务暂不可用' }, { status: 503 }),
      },
      { row: { ...provider, configured: true } },
    )
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    await user.click(screen.getByRole('button', { name: '校验连接' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('检查请求失败：检查服务暂不可用'),
    )
    expect(screen.queryByText('连接检查通过；尚未验证具体模型、资源权限或余额')).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '校验连接' }).disabled).toBe(false)
  })
})

describe('首次配置', () => {
  it.each([
    ['填好密钥', 'placeholder-key', true],
    ['没填密钥', '', undefined],
  ])('停用的平台%s后保存，启用字段为 %s', async (_, key, enabled) => {
    const { user, fetch } = renderRow({}, { row: { ...provider, enabled: false } })
    await openMore(user)
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    fireEvent.change(latency(), { target: { value: '12' } })
    fireEvent.focusOut(latency())
    if (key) await user.type(secret(), key)
    await user.click(screen.getByRole('button', { name: '仅保存' }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).enabled).toBe(enabled)
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
  })
})

describe('平台数值校验', () => {
  it('未完成数字阻止保存，折叠不清除错误，修正后可保存', async () => {
    const { user, fetch } = renderRow()
    await openMore(user)
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    fireEvent.change(latency(), { target: { value: '1e' } })
    expect(latency().validity.badInput).toBe(true)
    fireEvent.focusOut(latency())
    expect(latency().getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toContain('请输入有效数字')

    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    expect(writes(fetch)).toHaveLength(0)
    expect(document.activeElement).toBe(latency())

    // 折叠再展开：无效状态与提示都还在
    await user.click(toggle())
    await user.click(toggle())
    expect(latency().getAttribute('aria-invalid')).toBe('true')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    expect(writes(fetch)).toHaveLength(0)

    fireEvent.change(latency(), { target: { value: '123' } })
    fireEvent.focusOut(latency())
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    expect(writes(fetch)).toHaveLength(1)
  })

  it('回车先提交草稿，空值仍使用默认值，范围收拢后可以保存', async () => {
    const { user, fetch } = renderRow()
    await openMore(user)
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    latency().focus()
    fireEvent.change(latency(), { target: { value: '60000.9' } })
    fireEvent.keyDown(latency(), { key: 'Enter' })
    await waitFor(() => expect(latency().value).toBe('60000'))
    expect(writes(fetch)).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).settings.latencyMs).toBe(60000)

    fireEvent.change(latency(), { target: { value: '' } })
    fireEvent.focusOut(latency())
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(2))
    expect(JSON.parse(writes(fetch)[1]![1]!.body as string).settings).not.toHaveProperty(
      'latencyMs',
    )
  })
})

describe('平台枚举设置', () => {
  it('枚举档位保存后仍是数字而不是字符串', async () => {
    const { user, fetch } = renderRow()
    await openMore(user)
    await screen.findByRole('spinbutton', { name: '模拟耗时（毫秒）' })
    await user.click(screen.getByRole('combobox', { name: '耗时档位' }))
    await user.click(screen.getByRole('option', { name: '100' }))
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body.settings.latencyPreset).toBe(100)
    expect(typeof body.settings.latencyPreset).toBe('number')
  })
})

describe('平台草稿', () => {
  it('折叠再展开保留草稿且不自动保存', async () => {
    const { user, fetch } = renderRow()
    await openMore(user)
    await screen.findByRole<HTMLInputElement>('spinbutton', { name: '模拟耗时（毫秒）' })
    fireEvent.change(latency(), { target: { value: '321' } })
    fireEvent.focusOut(latency())
    await user.type(secret(), 'unsaved-placeholder')

    await user.click(toggle())
    await user.click(toggle())
    expect(latency().value).toBe('321')
    expect(secret().getAttribute('value')).toBe('unsaved-placeholder')
    expect(writes(fetch)).toHaveLength(0)
  })
})

describe('密钥组', () => {
  /** 两组已保存的密钥：个人（当前使用）和团队 */
  const twoGroups = () =>
    credView([credential('cred-1', '个人', true), credential('cred-2', '团队', true)], 'cred-1')

  it('其他窗口改过参数后，连续改标签不会提交旧参数，表单也不残留脏标记', async () => {
    let remote = twoGroups()
    const { user, fetch } = renderRow(
      {
        get: () => Response.json(remote),
        put: async (request) => {
          const body = await request.json()
          remote = {
            ...remote,
            settings: body.settings ?? remote.settings,
            credentials: [
              credential('cred-1', body.credentials.update[0].label, true),
              remote.credentials[1]!,
            ],
          }
          return Response.json(remote)
        },
      },
      { row: configuredProvider },
    )
    await screen.findByLabelText('「个人」的标签')
    remote = { ...remote, settings: { ...remote.settings, latencyMs: 1200 } }
    for (const [before, after] of [
      ['个人', '甲'],
      ['甲', '乙'],
    ] as const) {
      await user.type(screen.getByLabelText('「' + before + '」的标签'), after)
      await user.click(screen.getByRole('button', { name: '保存' }))
      await screen.findByLabelText('「' + after + '」的标签')
      expect(latency().value).toBe('1200')
      expect(screen.queryByText(/修改尚未保存/)).toBeNull()
    }
    expect(writes(fetch)).toHaveLength(2)
    for (const [, init] of writes(fetch))
      expect(JSON.parse(String(init?.body))).not.toHaveProperty('settings')
    expect(remote.settings.latencyMs).toBe(1200)
  })

  it('真正改设置时也保留预读时发现的其他窗口改动', async () => {
    let remote = twoGroups()
    const { user, fetch } = renderRow(
      { get: () => Response.json(remote) },
      { row: configuredProvider },
    )
    await screen.findByLabelText('「个人」的标签')
    fireEvent.change(latency(), { target: { value: '222' } })
    fireEvent.focusOut(latency())
    remote = { ...remote, settings: { ...remote.settings, queueMs: 1234 } }
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(JSON.parse(String(writes(fetch)[0]![1]?.body)).settings).toMatchObject({
      latencyMs: 222,
      queueMs: 1234,
    })
  })

  it('只有一组时不显示切换控件，标签留空表示不修改', async () => {
    const { user, fetch } = renderRow(
      {},
      { view: credView([credential('cred-1', '默认', true)], 'cred-1') },
    )
    expect(await screen.findByLabelText('「默认」的标签')).toBeTruthy()
    expect(screen.queryByText('使用中')).toBeNull()
    expect(screen.queryByRole('button', { name: '设为使用' })).toBeNull()
    expect(screen.getByRole('button', { name: '添加一组密钥' })).toBeTruthy()
    // 已填写的密钥只显示掩码，末四位可辨
    expect(card('cred-1').getByText('sk-••••••a1b2')).toBeTruthy()

    await user.type(card('cred-1').getByLabelText('「默认」的标签'), '个人')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body.credentials.update).toEqual([{ id: 'cred-1', label: '个人' }])
  })

  it('只改密钥组时负载不带 settings，不把别的窗口保存的设置冲掉', async () => {
    const one = credView([credential('cred-1', '个人', true)], 'cred-1')
    const { user, fetch } = renderRow({}, { view: one })
    await screen.findByLabelText('「个人」的标签')
    // 本地没动设置（别的窗口可能刚改过并保存），只添加一组密钥
    await user.click(screen.getByRole('button', { name: '添加一组密钥' }))
    await user.type(card('draft').getByLabelText('「新密钥组 1」的API Key'), 'team-key')
    await user.type(card('draft').getByLabelText('「新密钥组 1」的标签'), '团队')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body).not.toHaveProperty('settings')
    expect(body.credentials.add).toEqual([{ label: '团队', secrets: { MOCK_API_KEY: 'team-key' } }])
  })

  it('已保存组只填密钥即可保存，不需要标签', async () => {
    const { user, fetch } = renderRow({}, { row: configuredProvider, view: twoGroups() })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'new-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body.credentials.update).toEqual([
      { id: 'cred-2', secrets: { MOCK_API_KEY: 'new-key' } },
    ])
  })

  it('已保存组输入与当前标签相同的值不算改动，不重复提交', async () => {
    const { user, fetch } = renderRow({}, { row: configuredProvider, view: twoGroups() })
    await screen.findByLabelText('「个人」的标签')
    await user.type(card('cred-2').getByLabelText('「团队」的标签'), ' 团队 ')
    // 与当前标签同值：不算未保存，行级检查也保持可用
    expect(screen.queryByText(/修改尚未保存/)).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '校验连接' }).disabled).toBe(false)
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).credentials).toBeUndefined()
  })

  it('设置没保存时各卡的检查连接一并禁用', async () => {
    const { user } = renderRow(
      {
        // 保存后服务端存的就是提交的设置：回显才能回到未脏状态
        put: async (request) =>
          Response.json({ ...twoGroups(), settings: (await request.json()).settings }),
      },
      { row: configuredProvider, view: twoGroups() },
    )
    await screen.findByLabelText('「个人」的标签')
    expect(
      card('cred-1').getByRole<HTMLButtonElement>('button', { name: '校验「个人」的连接' })
        .disabled,
    ).toBe(false)
    fireEvent.change(latency(), { target: { value: '321' } })
    fireEvent.focusOut(latency())
    expect(
      card('cred-1').getByRole<HTMLButtonElement>('button', { name: '校验「个人」的连接' })
        .disabled,
    ).toBe(true)
    expect(
      card('cred-2').getByRole<HTMLButtonElement>('button', { name: '校验「团队」的连接' })
        .disabled,
    ).toBe(true)

    // 保存后恢复可用
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() =>
      expect(
        card('cred-1').getByRole<HTMLButtonElement>('button', { name: '校验「个人」的连接' })
          .disabled,
      ).toBe(false),
    )
  })

  it('两组时标记当前组，卡片显示当前组标签，设为使用单独保存', async () => {
    const two = (activeId: string) =>
      credView([credential('cred-1', '个人', true), credential('cred-2', '团队', true)], activeId)
    let active = 'cred-1'
    const { user, fetch } = renderRow(
      {
        put: async (request) => {
          const body = await request.json()
          if (body.activeCredential) active = body.activeCredential
          return Response.json(two(active))
        },
      },
      { row: configuredProvider, view: two('cred-1') },
    )
    expect(await screen.findByText('已连接 · 个人')).toBeTruthy()
    expect(card('cred-1').getByText('使用中')).toBeTruthy()
    expect(card('cred-2').queryByText('使用中')).toBeNull()

    await user.click(card('cred-2').getByRole('button', { name: '设为使用「团队」' }))
    await waitFor(() => expect(card('cred-2').queryByText('使用中')).not.toBeNull())
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string)).toEqual({
      activeCredential: 'cred-2',
    })
  })

  it('添加一组密钥：草稿卡保存时作为 credentials.add 提交', async () => {
    const one = credView([credential('cred-1', '个人', true)], 'cred-1')
    const { user, fetch } = renderRow(
      {
        put: async (request) =>
          Response.json(
            (await request.json()).credentials?.add
              ? credView(
                  [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
                  'cred-1',
                )
              : one,
          ),
      },
      { view: one },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(screen.getByRole('button', { name: '添加一组密钥' }))
    // 多张草稿按序号命名，不重名
    expect(screen.getByLabelText('「新密钥组 1」的标签')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '添加一组密钥' }))
    expect(screen.getByLabelText('「新密钥组 2」的标签')).toBeTruthy()
    await user.click(card('draft').getByRole('button', { name: '移除「新密钥组 2」' }))
    await user.type(card('draft').getByLabelText('「新密钥组 1」的API Key'), 'key-2')
    await user.type(card('draft').getByLabelText('「新密钥组 1」的标签'), '团队')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body.credentials.add).toEqual([{ label: '团队', secrets: { MOCK_API_KEY: 'key-2' } }])
    expect(body.credentials.update).toBeUndefined()
    // 保存后草稿卡变成已保存的组
    expect(card('cred-2').getByLabelText('「团队」的标签')).toBeTruthy()
  })

  it('新平台预填一张默认卡，没动过不提交，填完保存即创建第一组', async () => {
    const { user, fetch } = renderRow()
    const label = await screen.findByLabelText('「默认」的标签')
    expect(label).toBeTruthy()
    expect((label as HTMLInputElement).value).toBe('默认')

    // 只改设置：预填卡没动过，不作为新组提交
    await openMore(user)
    fireEvent.change(latency(), { target: { value: '321' } })
    fireEvent.focusOut(latency())
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已保存'))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).credentials).toBeUndefined()

    // 填了密钥：作为第一组提交
    await user.type(secret(), 'first-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(2))
    expect(JSON.parse(writes(fetch)[1]![1]!.body as string).credentials.add).toEqual([
      { label: '默认', secrets: { MOCK_API_KEY: 'first-key' } },
    ])
  })

  it('新加的草稿卡没填标签时阻止保存并聚焦标签输入', async () => {
    const { user, fetch } = renderRow({}, { row: configuredProvider, view: twoGroups() })
    await screen.findByLabelText('「个人」的标签')
    await user.click(screen.getByRole('button', { name: '添加一组密钥' }))
    const label = screen.getByLabelText('「新密钥组 1」的标签')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    expect(writes(fetch)).toHaveLength(0)
    expect(document.activeElement).toBe(label)
  })

  it('预填卡标签被清空后填了密钥：保存先要求补标签', async () => {
    const { user, fetch } = renderRow()
    const label = await screen.findByLabelText('「默认」的标签')
    fireEvent.change(label, { target: { value: '' } })
    await user.type(secret(), 'first-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    expect(writes(fetch)).toHaveLength(0)
    expect(document.activeElement).toBe(label)
  })

  it('删掉已保存组和最后一张草稿后，预填卡重新出现', async () => {
    const one = credView([credential('cred-1', '个人', true)], 'cred-1')
    const { user } = renderRow(
      {
        put: async (request) => {
          const body = await request.json()
          return Response.json(
            body.credentials?.remove?.length
              ? { ...one, credentials: [], activeCredential: null }
              : one,
          )
        },
      },
      { row: configuredProvider, view: one },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(screen.getByRole('button', { name: '添加一组密钥' }))
    await user.click(card('cred-1').getByRole('button', { name: '删除「个人」' }))
    await user.click(
      within(await screen.findByRole('dialog', { name: '删除密钥组「个人」？' })).getByRole(
        'button',
        { name: '删除' },
      ),
    )
    // 已保存组没了，剩一张手动加的草稿卡
    await waitFor(() => expect(card('draft').getByLabelText('「新密钥组 1」的标签')).toBeTruthy())

    await user.click(card('draft').getByRole('button', { name: '移除「新密钥组 1」' }))
    // 一个组都不剩：预填卡重新出现，新平台仍能创建第一组
    const seed = await screen.findByLabelText('「默认」的标签')
    expect((seed as HTMLInputElement).value).toBe('默认')
  })

  it('删除已保存的组需要确认，取消不发请求', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const { user, fetch } = renderRow(
      {
        put: async (request) => {
          const body = await request.json()
          return Response.json(
            body.credentials?.remove?.length
              ? credView([credential('cred-1', '个人', true)], 'cred-1')
              : two,
          )
        },
      },
      { view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-2').getByRole('button', { name: '删除「团队」' }))
    const dialog = await screen.findByRole('dialog', { name: '删除密钥组「团队」？' })
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(writes(fetch)).toHaveLength(0)

    await user.click(card('cred-2').getByRole('button', { name: '删除「团队」' }))
    const second = await screen.findByRole('dialog', { name: '删除密钥组「团队」？' })
    await user.click(within(second).getByRole('button', { name: '删除' }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).credentials.remove).toEqual(['cred-2'])
  })

  it('保存触发后台拉取时 busy 立即解除，连续两次保存只有后一次轮询生效', async () => {
    const row: ProviderInfo = {
      ...provider,
      id: 'acme/provider',
      title: '模型平台',
      configured: true,
      credentialCount: 0,
      testScope: 'configuration',
      settingsSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string', title: '业务空间' },
        },
      },
      secrets: [{ name: 'MOCK_API_KEY', title: 'API Key' }],
      supportsRemoteModels: true,
      remoteModelsScope: [],
    }
    // 每次保存后的后台拉取由测试放行；视图按保存次数区分，验证只有最后一次生效
    let stage: 'idle' | 'save1' | 'save2' | 'settled' = 'idle'
    const viewFor = (): ProviderConfigView => ({
      enabled: true,
      settings: {},
      secrets: {},
      credentials: [],
      activeCredential: null,
      unmatchedModels:
        stage === 'save1'
          ? ['gpt-1']
          : stage === 'save2'
            ? ['gpt-2']
            : stage === 'settled'
              ? ['gpt-final']
              : [],
      remoteModelsPending: stage === 'save1' || stage === 'save2',
    })
    let saved = 0
    const stagesSeen: string[] = []
    // 服务端回显保存后的 settings：保存成功后 dirty 清除，校验连接才可用
    let savedSettings: Record<string, unknown> = { workspaceId: 'workspace-a' }
    const { user } = renderRow(
      {
        get: () => {
          if (stage !== 'idle') stagesSeen.push(stage)
          return Response.json({ ...viewFor(), settings: savedSettings })
        },
        put: async (request) => {
          const body = (await request.json()) as { settings?: Record<string, unknown> }
          savedSettings = { ...savedSettings, ...body.settings }
          stage = stage === 'save1' ? 'save2' : 'save1'
          return Response.json({ ...viewFor(), settings: savedSettings })
        },
      },
      { row, settings: { workspaceId: 'workspace-a' }, onSaved: () => (saved += 1) },
    )
    const workspaceInput = await screen.findByRole('textbox', { name: '业务空间' })
    const saveButton = () => screen.getByRole('button', { name: '保存' })

    // 第一次保存：返回 pending 视图。busy 只等目录重载，不等后台拉取——
    // 按钮恢复可用时结果还没放行（stage 仍是 save1），「拉取中」提示承担状态
    fireEvent.change(workspaceInput, { target: { value: 'workspace-b' } })
    await user.click(saveButton())
    await waitFor(() => expect(saveButton()).toHaveProperty('disabled', false))
    expect(stage).toBe('save1')
    expect(screen.getByText('正在后台拉取模型列表，完成后自动更新')).toBeTruthy()
    expect(screen.getByRole('button', { name: '校验连接' })).toHaveProperty('disabled', false)
    expect(saved).toBe(1)

    // 第二次保存：应中止第一次的等待，只有这一次的轮询结果会生效
    fireEvent.change(workspaceInput, { target: { value: 'workspace-c' } })
    await user.click(saveButton())
    await waitFor(() => expect(saved).toBe(2))
    expect(saveButton()).toHaveProperty('disabled', false)

    // 放行最终结果：两次被取代/未生效的中间核对结果都不出现，只有最终值
    stage = 'settled'
    await waitFor(
      () => expect(document.querySelector('details li')?.textContent).toBe('gpt-final'),
      { timeout: 4000 },
    )
    // 界面上只有最终结果：被中止的第一次等待即便返回也直接丢弃，不会写回旧核对结果
    const seen = Array.from(document.querySelectorAll('details li')).map((item) => item.textContent)
    expect(seen).toEqual(['gpt-final'])
    expect(seen).not.toContain('gpt-1')
    expect(seen).not.toContain('gpt-2')
    expect(saved).toBe(3)
  })

  it('后台轮询失败时保留视图，提示手动刷新且不冒泡', async () => {
    const row: ProviderInfo = {
      ...provider,
      id: 'acme/provider',
      title: '模型平台',
      configured: true,
      credentialCount: 0,
      testScope: 'configuration',
      settingsSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string', title: '业务空间' },
        },
      },
      secrets: [{ name: 'MOCK_API_KEY', title: 'API Key' }],
      supportsRemoteModels: true,
      remoteModelsScope: [],
    }
    const initial = (): ProviderConfigView => ({
      enabled: true,
      settings: {},
      secrets: {},
      credentials: [],
      activeCredential: null,
      unmatchedModels: ['gpt-initial'],
    })
    let saved = 0
    let pollFailed = false
    const { user } = renderRow(
      {
        get: (request) => {
          // 保存后的轮询读取一律失败： PUT 用同一路径但 method 区分
          if (request.method === 'GET' && pollFailed)
            return Response.json(
              { error: 'test_failure', message: '配置暂不可用' },
              { status: 503 },
            )
          return Response.json(initial())
        },
        put: async () => {
          pollFailed = true
          return Response.json({
            ...initial(),
            remoteModelsPending: true,
          })
        },
      },
      { row, settings: { workspaceId: 'workspace-a' }, onSaved: () => (saved += 1) },
    )
    const workspaceInput = await screen.findByRole('textbox', { name: '业务空间' })
    fireEvent.change(workspaceInput, { target: { value: 'workspace-b' } })
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(screen.getByText('正在后台拉取模型列表，完成后自动更新')).toBeTruthy(),
    )

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('请手动刷新'), {
      timeout: 4000,
    })
    expect(document.querySelector('details li')?.textContent).toBe('gpt-initial')
    expect(saved).toBe(1)
    expect(screen.queryByText('正在后台拉取模型列表，完成后自动更新')).toBeNull()
    expect(screen.getByRole('button', { name: '刷新模型列表' })).toHaveProperty('disabled', false)
  })

  it('删除当前组触发后台拉取时轮询等待，完成后刷新核对结果并解除禁用', async () => {
    const row: ProviderInfo = {
      ...provider,
      id: 'acme/provider',
      title: '模型平台',
      configured: true,
      credentialCount: 2,
      activeCredentialLabel: 'A',
      testScope: 'configuration',
      settingsSchema: {
        type: 'object',
        properties: {},
      },
      secrets: [{ name: 'MOCK_API_KEY', title: 'API Key' }],
      supportsRemoteModels: true,
      remoteModelsScope: [],
    }
    const two = credView([credential('a', 'A', true), credential('b', 'B', true)], 'a')
    const withUnmatched = (over: Partial<ProviderConfigView> = {}): ProviderConfigView => ({
      ...two,
      unmatchedModels: ['gpt-a'],
      ...over,
    })
    // PUT 删除后服务端启动后台拉取：视图带 pending；轮询读到放行后的最终视图
    let stage: 'idle' | 'pending' | 'settled' = 'idle'
    const pendingView = withUnmatched({
      credentials: [credential('b', 'B', true)],
      activeCredential: 'b',
      remoteModelsPending: true,
    })
    const settledView = withUnmatched({
      credentials: [credential('b', 'B', true)],
      activeCredential: 'b',
      unmatchedModels: ['gpt-b'],
    })
    let saved = 0
    const { user } = renderRow(
      {
        get: () =>
          Response.json(
            stage === 'pending' ? pendingView : stage === 'settled' ? settledView : withUnmatched(),
          ),
        put: async () => {
          stage = 'pending'
          return Response.json(pendingView)
        },
      },
      { row, view: withUnmatched(), onSaved: () => (saved += 1) },
    )
    await screen.findByLabelText('「A」的标签')
    expect(document.querySelector('details li')?.textContent).toBe('gpt-a')

    await user.click(card('a').getByRole('button', { name: '删除「A」' }))
    await user.click(
      within(await screen.findByRole('dialog', { name: '删除密钥组「A」？' })).getByRole('button', {
        name: '删除',
      }),
    )
    // 删除返回的视图带 pending：页面立即显示拉取中并禁用手动刷新
    await waitFor(() =>
      expect(screen.getByText('正在后台拉取模型列表，完成后自动更新')).toBeTruthy(),
    )
    expect(screen.getByRole('button', { name: '刷新模型列表' })).toHaveProperty('disabled', true)
    expect(saved).toBe(1)

    // 后台拉取完成（延迟结束）：轮询读到最终视图，核对结果换成 B 上下文的结果
    stage = 'settled'
    // 轮询间隔 1.5 秒：放宽等待窗口
    await waitFor(() => expect(document.querySelector('details li')?.textContent).toBe('gpt-b'), {
      timeout: 4000,
    })
    expect(screen.queryByText('正在后台拉取模型列表，完成后自动更新')).toBeNull()
    expect(screen.getByRole('button', { name: '刷新模型列表' })).toHaveProperty('disabled', false)
    expect(saved).toBe(2)
  })

  it('删除正在使用的组时提示会切到剩下的组', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const { user } = renderRow({ put: () => Response.json(two) }, { view: two })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '删除「个人」' }))
    const dialog = await screen.findByRole('dialog', { name: '删除密钥组「个人」？' })
    expect(dialog.textContent).toContain('删除后会改用「团队」的密钥')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
  })

  it('删除前按使用情况说明后果，没有使用时保持简短确认', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 3 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    const { user } = renderRow({ put: () => Response.json(two) }, { view: two })
    await screen.findByLabelText('「个人」的标签')

    await user.click(card('cred-1').getByRole('button', { name: '删除「个人」' }))
    const dialog = await screen.findByRole('dialog', { name: '删除密钥组「个人」？' })
    expect(dialog.textContent).toContain('有 2 个任务的结果还没取回')
    expect(dialog.textContent).toContain('3 个音色属于这组 Key')
    expect(dialog.textContent).toContain('删除后这些结果无法再取回，这些音色也无法再配音')
    // 正在使用的组：后果之后仍说明会切换到哪一组
    expect(dialog.textContent).toContain('删除后会改用「团队」的密钥')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))

    await user.click(card('cred-2').getByRole('button', { name: '删除「团队」' }))
    const short = await screen.findByRole('dialog', { name: '删除密钥组「团队」？' })
    expect(short.textContent).not.toContain('还没取回')
    expect(short.textContent).not.toContain('音色')
    await user.click(within(short).getByRole('button', { name: '取消' }))
  })

  it('多组时卡片按使用情况显示轻量摘要，单组或全为 0 时不显示', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 3 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    renderRow({}, { view: two })
    await screen.findByLabelText('「个人」的标签')
    expect(card('cred-1').getByText('2 个任务待取回 · 3 个音色')).toBeTruthy()
    expect(card('cred-2').queryByText(/待取回/)).toBeNull()
    expect(card('cred-2').queryByText(/音色/)).toBeNull()
  })

  it('单组时卡片不显示使用摘要，影响只在确认里说', async () => {
    const one = credView(
      [{ ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 3 } }],
      'cred-1',
    )
    renderRow({}, { view: one })
    await screen.findByLabelText('「个人」的标签')
    expect(card('cred-1').queryByText(/待取回/)).toBeNull()
    expect(card('cred-1').queryByText(/个音色/)).toBeNull()
  })

  it('卡片上的检查连接指定用那一组密钥，有没保存的输入时先禁用', async () => {
    const bodies: unknown[] = []
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const { user } = renderRow(
      {
        test: async (request) => {
          bodies.push(await request.json())
          return Response.json(testOk)
        },
      },
      { view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-2').getByRole('button', { name: '校验「团队」的连接' }))
    await waitFor(() => expect(bodies).toEqual([{ credential: 'cred-2' }]))

    // 这张卡填了没保存的密钥：先保存才能检查
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'new-key')
    expect(
      card('cred-2').getByRole<HTMLButtonElement>('button', { name: '校验「团队」的连接' })
        .disabled,
    ).toBe(true)
  })

  it('替换仍在使用的密钥前确认：仍然替换按 update 提交，取消不发请求', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 3 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    const { user, fetch } = renderRow({ put: () => Response.json(two) }, { view: two })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'brand-new-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))

    const dialog = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    expect(dialog.textContent).toContain('「个人」：2 个任务待取回 · 3 个音色')
    expect(dialog.textContent).toContain(
      '如果新 Key 属于另一个账号，这些 Key 名下的结果和音色会失效',
    )
    expect(dialog.textContent).toContain('换账号建议「添加一组密钥」')
    // 初始焦点在推荐项「改为添加新组」上
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: '改为添加新组' }),
      ),
    )
    // 取消：不动任何东西
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(writes(fetch)).toHaveLength(0)

    // 仍然替换：按 update 提交
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    const second = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    await user.click(within(second).getByRole('button', { name: '仍然替换' }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).credentials.update).toEqual([
      { id: 'cred-1', secrets: { MOCK_API_KEY: 'brand-new-key' } },
    ])
  })

  it('同时改标签和 Key 后改为添加新组：原组标签退回，保存时不含原组 update', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 0, voices: 2 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    let added = false
    const { user, fetch } = renderRow(
      {
        put: async (request) => {
          const body = await request.json()
          if (body.credentials?.add?.length) added = true
          return Response.json(
            added
              ? credView(
                  [
                    { ...credential('cred-1', '个人', true), usage: { tasks: 0, voices: 2 } },
                    credential('cred-2', '团队', true),
                    credential('cred-3', '备用', true),
                  ],
                  'cred-1',
                )
              : two,
          )
        },
      },
      { view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    // 同时改标签和 Key
    await user.type(card('cred-1').getByLabelText('「个人」的标签'), '家里')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'moved-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))

    const dialog = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    await user.click(within(dialog).getByRole('button', { name: '改为添加新组' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 原组保持不变：标签草稿退回（输入为空 = 不修改），密钥输入清空
    expect((card('cred-1').getByLabelText('「个人」的标签') as HTMLInputElement).value).toBe('')
    expect(card('cred-1').queryByLabelText('「个人」的API Key')).toBeNull()
    expect(card('draft').getByLabelText('「新密钥组 1」的API Key').getAttribute('value')).toBe(
      'moved-key',
    )

    // 补上标签再保存：负载只有 credentials.add，原组不改名也不换 Key
    const label = card('draft').getByLabelText('「新密钥组 1」的标签') as HTMLInputElement
    expect(document.activeElement).toBe(label)
    await user.type(label, '备用')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body.credentials.add).toEqual([
      { label: '备用', secrets: { MOCK_API_KEY: 'moved-key' } },
    ])
    expect(body.credentials.update).toBeUndefined()
  })

  it('改为添加新组：刚输入的密钥移到新草稿卡并聚焦标签，原组不变，保存时按 add 提交', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 0, voices: 2 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    let replaced = false
    const { user, fetch } = renderRow(
      {
        put: async (request) => {
          const body = await request.json()
          if (body.credentials?.add?.length) replaced = true
          return Response.json(
            replaced
              ? credView(
                  [
                    { ...credential('cred-1', '个人', true), usage: { tasks: 0, voices: 2 } },
                    credential('cred-2', '团队', true),
                    credential('cred-3', '备用', true),
                  ],
                  'cred-1',
                )
              : two,
          )
        },
      },
      { view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'moved-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))

    const dialog = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    await user.click(within(dialog).getByRole('button', { name: '改为添加新组' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 没有发出保存：原组不变，刚输入的密钥落到新草稿卡，标签留空并聚焦
    expect(writes(fetch)).toHaveLength(0)
    const label = card('draft').getByLabelText('「新密钥组 1」的标签') as HTMLInputElement
    expect(label.value).toBe('')
    expect(document.activeElement).toBe(label)
    expect(card('cred-1').queryByLabelText('「个人」的API Key')).toBeNull()
    expect(card('draft').getByLabelText('「新密钥组 1」的API Key').getAttribute('value')).toBe(
      'moved-key',
    )

    // 补上标签再保存：负载是 credentials.add 而不是 update
    await user.type(label, '备用')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body.credentials.add).toEqual([
      { label: '备用', secrets: { MOCK_API_KEY: 'moved-key' } },
    ])
    expect(body.credentials.update).toBeUndefined()
  })

  it('多张使用中的卡一起替换：文案按组分行，一次确认作用于全部卡', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 3 } },
        { ...credential('cred-2', '团队', true), usage: { tasks: 1, voices: 0 } },
      ],
      'cred-1',
    )
    const { user, fetch } = renderRow({ put: () => Response.json(two) }, { view: two })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'key-a')
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'key-b')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))

    const dialog = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    expect(dialog.textContent).toContain('「个人」：2 个任务待取回 · 3 个音色')
    expect(dialog.textContent).toContain('「团队」：1 个任务待取回')
    await user.click(within(dialog).getByRole('button', { name: '仍然替换' }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).credentials.update).toEqual([
      { id: 'cred-1', secrets: { MOCK_API_KEY: 'key-a' } },
      { id: 'cred-2', secrets: { MOCK_API_KEY: 'key-b' } },
    ])
  })

  it('多张使用中的卡改为添加新组：各移一张草稿卡，原两组都没有 update', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 0 } },
        { ...credential('cred-2', '团队', true), usage: { tasks: 0, voices: 1 } },
      ],
      'cred-1',
    )
    const { user, fetch } = renderRow({ put: () => Response.json(two) }, { view: two })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'key-a')
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'key-b')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))

    const dialog = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    await user.click(within(dialog).getByRole('button', { name: '改为添加新组' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes(fetch)).toHaveLength(0)
    // 每张卡各移一张草稿卡，原组的输入全部退回
    expect(screen.getByLabelText('「新密钥组 1」的API Key').getAttribute('value')).toBe('key-a')
    expect(screen.getByLabelText('「新密钥组 2」的API Key').getAttribute('value')).toBe('key-b')
    expect((screen.getByLabelText('「个人」的标签') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('「团队」的标签') as HTMLInputElement).value).toBe('')

    // 补齐两张标签再保存：只有 add，原两组不动
    await user.type(screen.getByLabelText('「新密钥组 1」的标签'), '备用一')
    await user.type(screen.getByLabelText('「新密钥组 2」的标签'), '备用二')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    const body = JSON.parse(writes(fetch)[0]![1]!.body as string)
    expect(body.credentials.add).toEqual([
      { label: '备用一', secrets: { MOCK_API_KEY: 'key-a' } },
      { label: '备用二', secrets: { MOCK_API_KEY: 'key-b' } },
    ])
    expect(body.credentials.update).toBeUndefined()
  })

  it('确认前重新读取最新 usage：缓存为 0 时删除也提示影响', async () => {
    const cached = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const fresh = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 0 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    let reads = 0
    const { user } = renderRow(
      {
        get: () => {
          reads++
          return Response.json(reads === 1 ? cached : fresh)
        },
      },
      { view: cached },
    )
    await screen.findByLabelText('「个人」的标签')
    // 缓存里的 usage 是 0，卡片上没有摘要；确认前重新读取才发现有未取回的结果
    expect(card('cred-1').queryByText(/待取回/)).toBeNull()
    await user.click(card('cred-1').getByRole('button', { name: '删除「个人」' }))
    const dialog = await screen.findByRole('dialog', { name: '删除密钥组「个人」？' })
    expect(dialog.textContent).toContain('有 2 个任务的结果还没取回')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
  })

  it('确认前重新读取最新 usage：缓存为 0 时替换也弹确认，草稿不被覆盖', async () => {
    const cached = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const fresh = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 0, voices: 2 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    let reads = 0
    const { user, fetch } = renderRow(
      {
        get: () => {
          reads++
          return Response.json(reads === 1 ? cached : fresh)
        },
      },
      { view: cached },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'brand-new-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))

    const dialog = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    expect(dialog.textContent).toContain('「个人」：2 个音色')
    // 取消：刚输入的密钥还在，服务端数据已同步但不覆盖草稿
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(writes(fetch)).toHaveLength(0)
    expect((card('cred-1').getByLabelText('「个人」的API Key') as HTMLInputElement).value).toBe(
      'brand-new-key',
    )
  })

  it('重新读取配置失败时退回缓存值照常进行，不阻断', async () => {
    const cached = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    let reads = 0
    const { user, fetch } = renderRow(
      {
        get: () => {
          reads++
          return reads === 1
            ? Response.json(cached)
            : Response.json({ error: 'unavailable', message: '暂不可用' }, { status: 503 })
        },
      },
      { view: cached },
    )
    await screen.findByLabelText('「个人」的标签')
    // 删除：拿不到最新值就按缓存（usage 0）给简短确认
    await user.click(card('cred-1').getByRole('button', { name: '删除「个人」' }))
    const dialog = await screen.findByRole('dialog', { name: '删除密钥组「个人」？' })
    expect(dialog.textContent).not.toContain('还没取回')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))

    // 替换：同样不弹确认，直接保存
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'fresh-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('平台带文档链接时在密钥区给出「获取密钥」外链', async () => {
    renderRow({}, { row: { ...provider, docsUrl: 'https://example.com/keys' } })
    const link = await screen.findByRole('link', { name: '获取密钥' })
    expect(link.getAttribute('href')).toBe('https://example.com/keys')
    expect(link.getAttribute('rel')).toBe('noreferrer')
  })

  it('密钥粘贴自动去掉首尾空白，回车按主操作保存并校验', async () => {
    const created = credView([credential('cred-new', '默认', true)], 'cred-new')
    const { fetch } = renderRow({ put: () => Response.json(created) })
    const input = await screen.findByLabelText('「默认」的API Key')
    fireEvent.change(input, { target: { value: '  first-key  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('连接检查通过'))
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).credentials.add).toEqual([
      { label: '默认', secrets: { MOCK_API_KEY: 'first-key' } },
    ])
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('密钥输入可以在明文与掩码之间切换', async () => {
    renderRow()
    const input = await screen.findByLabelText('「默认」的API Key')
    expect(input.getAttribute('type')).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: '显示「默认」的密钥' }))
    expect(input.getAttribute('type')).toBe('text')
    fireEvent.click(screen.getByRole('button', { name: '隐藏「默认」的密钥' }))
    expect(input.getAttribute('type')).toBe('password')
  })

  it('已保存的密钥显示掩码，更换就地展开，取消恢复掩码', async () => {
    const one = credView([credential('cred-1', '个人', true)], 'cred-1')
    const { user } = renderRow({}, { view: one })
    await screen.findByLabelText('「个人」的标签')
    expect(card('cred-1').getByText('sk-••••••a1b2')).toBeTruthy()
    expect(card('cred-1').queryByLabelText('「个人」的API Key')).toBeNull()

    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'new-key')
    await user.click(card('cred-1').getByRole('button', { name: '取消更换「个人」的密钥' }))
    // 取消后回到掩码，刚输入的密钥不再显示
    expect(card('cred-1').queryByLabelText('「个人」的API Key')).toBeNull()
    expect(card('cred-1').getByText('sk-••••••a1b2')).toBeTruthy()
  })

  it('未配置平台的「保存并校验」保存后立即校验，结果就地显示', async () => {
    const created = credView([credential('cred-new', '默认', true)], 'cred-new')
    const { user, fetch } = renderRow({ put: () => Response.json(created) })
    await user.type(await screen.findByLabelText('「默认」的API Key'), 'first-key')
    await user.click(screen.getByRole('button', { name: '保存并校验' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('连接检查通过'))
    expect(writes(fetch)).toHaveLength(1)
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('当前组校验失败后状态徽章变成「校验失败」，重新校验只用这一组', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const bodies: unknown[] = []
    const { user } = renderRow(
      {
        test: async (request) => {
          bodies.push(await request.json())
          return Response.json({
            ok: false,
            scope: 'connection',
            modelAccess: 'unverified',
            checkedAt: 1,
            code: 'auth',
            message: '密钥无效',
          })
        },
      },
      { row: configuredProvider, view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '校验「个人」的连接' }))
    await waitFor(() => expect(screen.getByText('校验失败')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toBe('检查失败：密钥无效')
    expect(bodies).toEqual([{ credential: 'cred-1' }])
  })

  it('更换时就地输入删空不收起，保存成功后才回到掩码', async () => {
    const one = credView([credential('cred-1', '个人', true)], 'cred-1')
    const updated = credView(
      [{ ...credential('cred-1', '个人', true), secretHints: { MOCK_API_KEY: 'new-••••••wxyz' } }],
      'cred-1',
    )
    const { user } = renderRow({ put: () => Response.json(updated) }, { view: one })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    const input = card('cred-1').getByLabelText('「个人」的API Key')
    await user.type(input, 'abc')
    // 删空只是没填，不把输入框收走：焦点和已输入的上下文都还在
    fireEvent.change(input, { target: { value: '' } })
    expect(card('cred-1').getByLabelText('「个人」的API Key')).toBeTruthy()

    await user.type(input, 'new-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(card('cred-1').queryByLabelText('「个人」的API Key')).toBeNull())
    expect(card('cred-1').getByText('new-••••••wxyz')).toBeTruthy()
  })

  it('取消更换后明文状态复位，下次更换仍以掩码输入开始', async () => {
    const one = credView([credential('cred-1', '个人', true)], 'cred-1')
    const { user } = renderRow({}, { view: one })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.click(card('cred-1').getByRole('button', { name: '显示「个人」的密钥' }))
    expect(card('cred-1').getByLabelText('「个人」的API Key').getAttribute('type')).toBe('text')

    await user.click(card('cred-1').getByRole('button', { name: '取消更换「个人」的密钥' }))
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    expect(card('cred-1').getByLabelText('「个人」的API Key').getAttribute('type')).toBe('password')
  })

  it('改为添加新组只收起被迁移的组，其他组的未保存密钥保持展开', async () => {
    const two = credView(
      [
        { ...credential('cred-1', '个人', true), usage: { tasks: 2, voices: 0 } },
        credential('cred-2', '团队', true),
      ],
      'cred-1',
    )
    const { user } = renderRow({ put: () => Response.json(two) }, { view: two })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '更换「个人」的API Key' }))
    await user.type(card('cred-1').getByLabelText('「个人」的API Key'), 'key-a')
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'key-b')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))

    const dialog = await screen.findByRole('dialog', { name: '替换仍在使用的密钥？' })
    await user.click(within(dialog).getByRole('button', { name: '改为添加新组' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 只有被迁移的「个人」回到掩码；「团队」的新值还没保存，输入和内容都必须留着
    expect(card('cred-1').queryByLabelText('「个人」的API Key')).toBeNull()
    expect((card('cred-2').getByLabelText('「团队」的API Key') as HTMLInputElement).value).toBe(
      'key-b',
    )
  })

  it('校验备用组通过不会把仍失败的当前组标成已连接', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const { user } = renderRow(
      {
        test: async (request) => {
          const body = (await request.json()) as { credential?: string }
          return Response.json(
            body.credential === 'cred-2'
              ? testOk
              : {
                  ok: false,
                  scope: 'connection',
                  modelAccess: 'unverified',
                  checkedAt: 1,
                  code: 'auth',
                  message: '密钥无效',
                },
          )
        },
      },
      { row: configuredProvider, view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '校验「个人」的连接' }))
    await waitFor(() => expect(screen.getByText('校验失败')).toBeTruthy())

    await user.click(card('cred-2').getByRole('button', { name: '校验「团队」的连接' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('连接检查通过'))
    // 备用组通过不代表当前组恢复
    expect(screen.getByText('校验失败')).toBeTruthy()
    expect(screen.queryByText('已连接 · 个人')).toBeNull()
  })

  it('校验备用组失败不会把正常的当前组标成失败', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const { user } = renderRow(
      {
        test: () =>
          Response.json({
            ok: false,
            scope: 'connection',
            modelAccess: 'unverified',
            checkedAt: 1,
            code: 'auth',
            message: '密钥无效',
          }),
      },
      { row: configuredProvider, view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-2').getByRole('button', { name: '校验「团队」的连接' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('检查失败'))
    // 当前组没有校验过，徽章保持已连接
    expect(screen.getByText('已连接 · 个人')).toBeTruthy()
    expect(screen.queryByText('校验失败')).toBeNull()
  })

  it('首次保存并校验用保存后新建的密钥组 id 记录结果', async () => {
    const created = credView([credential('cred-new', '默认', true)], 'cred-new')
    const bodies: unknown[] = []
    const { user } = renderRow({
      put: () => Response.json(created),
      test: async (request) => {
        bodies.push(await request.json())
        return Response.json({
          ok: false,
          scope: 'connection',
          modelAccess: 'unverified',
          checkedAt: 1,
          code: 'auth',
          message: '密钥无效',
        })
      },
    })
    await user.type(await screen.findByLabelText('「默认」的API Key'), 'first-key')
    await user.click(screen.getByRole('button', { name: '保存并校验' }))
    await waitFor(() => expect(bodies).toEqual([{ credential: 'cred-new' }]))
    expect(screen.getByRole('alert').textContent).toBe('检查失败：密钥无效')
  })

  it('重新校验遇到请求错误时显示新错误，不被上次成功结果遮住', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    let failing = false
    const { user } = renderRow(
      {
        test: () =>
          failing
            ? Response.json({ error: 'unavailable', message: '检查服务暂不可用' }, { status: 503 })
            : Response.json(testOk),
      },
      { row: configuredProvider, view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '校验「个人」的连接' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('连接检查通过'))

    failing = true
    await user.click(card('cred-1').getByRole('button', { name: '校验「个人」的连接' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('检查请求失败：检查服务暂不可用'),
    )
    expect(screen.queryByText(/连接检查通过/)).toBeNull()
  })

  it('添加空草稿或编辑其他组的草稿不清除当前组的校验失败', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const { user } = renderRow(
      {
        test: () =>
          Response.json({
            ok: false,
            scope: 'connection',
            modelAccess: 'unverified',
            checkedAt: 1,
            code: 'auth',
            message: '密钥无效',
          }),
      },
      { row: configuredProvider, view: two },
    )
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-1').getByRole('button', { name: '校验「个人」的连接' }))
    await waitFor(() => expect(screen.getByText('校验失败')).toBeTruthy())

    // 加一张空草稿只是新组的入口，不改变已校验组的配置
    await user.click(screen.getByRole('button', { name: '添加一组密钥' }))
    expect(screen.getByText('校验失败')).toBeTruthy()

    // 编辑其他组的标签与密钥草稿同样不影响
    await user.type(card('cred-2').getByLabelText('「团队」的标签'), '团队二')
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'new-key')
    expect(screen.getByText('校验失败')).toBeTruthy()
  })

  it('未配置时模型折叠、必填密钥与保存并校验在前，可选密钥和设置收进更多设置', async () => {
    // 必填 + 可选密钥：必填区只放必填，可选的收进「更多设置」
    const mixed = {
      ...provider,
      secrets: [
        { ...provider.secrets[0]!, required: true },
        { name: 'EXTRA_KEY', title: '存储 Access Key' },
      ],
    }
    const { user } = renderRow({}, { row: mixed })
    const key = await screen.findByLabelText('「默认」的API Key')
    // 模型标签默认只有一行入口
    expect(screen.getByRole('button', { name: '1 个模型 · 展开' })).toBeTruthy()
    expect(screen.queryByText('Mock 对话')).toBeNull()
    // 可选密钥与平台设置默认收起（内容保留在 hidden 容器里）
    expect(screen.getByLabelText('「默认」的存储 Access Key').closest('[hidden]')).toBeTruthy()
    expect(screen.getByLabelText('模拟耗时（毫秒）').closest('[hidden]')).toBeTruthy()
    // 主操作在「更多设置」下方，且只有保存并校验 + 仅保存
    const primary = screen.getByRole('button', { name: '保存并校验' })
    expect(key.compareDocumentPosition(primary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('button', { name: '仅保存' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '校验连接' })).toBeNull()

    await user.click(screen.getByRole('button', { name: '1 个模型 · 展开' }))
    expect(screen.getByText('Mock 对话')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '更多设置' }))
    expect(screen.getByLabelText('「默认」的存储 Access Key')).toBeTruthy()
    expect(screen.getByRole('spinbutton', { name: '模拟耗时（毫秒）' })).toBeTruthy()
  })

  it('只有一组密钥时隐藏组内校验按钮；未配置时也不显示底部校验', async () => {
    const one = credView([credential('cred-1', '个人', true)], 'cred-1')
    renderRow({}, { view: one })
    await screen.findByLabelText('「个人」的标签')
    expect(screen.queryByRole('button', { name: '校验「个人」的连接' })).toBeNull()
    expect(screen.queryByRole('button', { name: '校验连接' })).toBeNull()
  })

  it('任选一组的鉴权密钥留在主区域，并提示填写方式', async () => {
    const { user } = renderRow({}, { row: alternativeAuth })
    await screen.findByLabelText('「默认」的API Key')
    expect(screen.getByText(/任选一组填写/)).toBeTruthy()
    expect(screen.getByLabelText('「默认」的APP ID')).toBeTruthy()
    expect(screen.getByLabelText('「默认」的Access Key')).toBeTruthy()
    // 完全不参与鉴权的可选密钥收进默认隐藏的「更多设置」
    const bucket = screen.getByLabelText('「默认」的存储桶')
    expect(bucket.closest('[hidden]')).toBeTruthy()
    await openMore(user)
    expect(bucket.closest('[hidden]')).toBeNull()
  })

  it('不展开更多设置也能直接保存密钥', async () => {
    // 组合鉴权的 API Key 就在主区域，不需要展开更多设置
    const { user, fetch } = renderRow({}, { row: alternativeAuth })
    await user.type(await screen.findByLabelText('「默认」的API Key'), 'first-key')
    await user.click(screen.getByRole('button', { name: '仅保存' }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(screen.getByRole('status').textContent).toContain('已保存')
  })

  it('更多设置收起后保存仍拦截无效数字，自动展开并聚焦到出错的字段', async () => {
    const { user, fetch } = renderRow({})
    await screen.findByLabelText('「默认」的API Key')
    await user.click(screen.getByRole('button', { name: '更多设置' }))
    fireEvent.change(latency(), { target: { value: '1e' } })
    fireEvent.focusOut(latency())
    expect(latency().getAttribute('aria-invalid')).toBe('true')

    await user.click(screen.getByRole('button', { name: '更多设置' }))
    expect(screen.getByRole('button', { name: '更多设置' }).getAttribute('aria-expanded')).toBe(
      'false',
    )
    await user.click(screen.getByRole('button', { name: '仅保存' }))
    expect(writes(fetch)).toHaveLength(0)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '更多设置' }).getAttribute('aria-expanded')).toBe(
        'true',
      ),
    )
    expect(document.activeElement).toBe(latency())
  })

  it('替换没有使用的密钥组不打扰，直接保存', async () => {
    const two = credView(
      [credential('cred-1', '个人', true), credential('cred-2', '团队', true)],
      'cred-1',
    )
    const { user, fetch } = renderRow({ put: () => Response.json(two) }, { view: two })
    await screen.findByLabelText('「个人」的标签')
    await user.click(card('cred-2').getByRole('button', { name: '更换「团队」的API Key' }))
    await user.type(card('cred-2').getByLabelText('「团队」的API Key'), 'fresh-key')
    await user.click(screen.getByRole('button', { name: /^(保存|仅保存)$/ }))
    await waitFor(() => expect(writes(fetch)).toHaveLength(1))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(JSON.parse(writes(fetch)[0]![1]!.body as string).credentials.update).toEqual([
      { id: 'cred-2', secrets: { MOCK_API_KEY: 'fresh-key' } },
    ])
  })
})
