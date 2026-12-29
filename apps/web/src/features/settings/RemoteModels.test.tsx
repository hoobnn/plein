// @vitest-environment happy-dom
import {
  REMOTE_MODELS_PULL_TIMEOUT_MS,
  type ProviderConfigView,
  type ProviderInfo,
} from '@plein/protocol'
import { describe, expect, it } from 'vite-plus/test'
import { mockFetch } from '../../testing/fetch'
import { renderApp, screen, waitFor } from '../../testing/render'
import { awaitRemoteModelsSettled, RemoteModels } from './RemoteModels'

const provider = (over: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id: 'acme/x',
  plugin: 'acme/p',
  title: '测试平台',
  enabled: true,
  configured: true,
  credentialCount: 1,
  settingsSchema: {},
  secrets: [],
  models: [{ id: 'known', title: '已知模型', capabilities: ['text.chat'] }],
  supportsRemoteModels: true,
  remoteModels: { fetchedAt: null, status: 'idle' },
  remoteModelsScope: ['text.chat'],
  ...over,
})

function serve(refresh?: () => Response, config?: unknown) {
  return mockFetch((request) => {
    const path = new URL(request.url).pathname
    if (request.method === 'POST' && path.includes('/remote-models/refresh'))
      return refresh?.() ?? Response.json({ fetchedAt: Date.now(), status: 'fresh' })
    if (path === '/api/providers/acme/x/config') return Response.json(config ?? {})
    return Response.json({}, { status: 404 })
  })
}

describe('远端模型列表区域', () => {
  it('默认轮询只取轻量状态，超时时必须带回完整视图', async () => {
    const queries: string[] = []
    const view = {
      remoteModelsPending: true,
      enabled: true,
      settings: { region: 'cn' },
      credentials: [],
      secrets: {},
      activeCredential: null,
    }
    mockFetch((request) => {
      const query = new URL(request.url).search
      queries.push(query)
      return Response.json(query ? { remoteModelsPending: true } : view)
    })
    expect(await awaitRemoteModelsSettled('acme/x', { attempts: 3, delayMs: 0 })).toEqual(view)
    expect(queries).toEqual(['?poll=remote-models', '?poll=remote-models', ''])
  })

  it('平台不支持拉取时不渲染任何内容', () => {
    serve()
    const { container } = renderApp(
      <RemoteModels
        provider={provider({ supportsRemoteModels: undefined })}
        onRefreshed={() => {}}
      />,
    )
    expect(container.textContent).toBe('')
  })

  it('没拉取过时提示，刷新成功后回调父级重载目录', async () => {
    serve()
    let refreshed = 0
    const { user } = renderApp(
      <RemoteModels
        provider={provider()}
        onRefreshed={() => {
          refreshed += 1
        }}
      />,
    )
    expect(screen.getByText('还没有从平台拉取过模型列表')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '刷新模型列表' }))
    // 状态来自目录里的 provider.remoteModels：刷新成功后由父级重载目录带新 props
    await waitFor(() => expect(refreshed).toBe(1))
    expect(screen.queryByText(/失败/)).toBeNull()
  })

  it('刷新失败显示原因，不影响下次刷新', async () => {
    let fail = true
    serve(() =>
      fail
        ? Response.json({ error: 'invalid', message: '平台 502' }, { status: 502 })
        : Response.json({ fetchedAt: Date.now(), status: 'fresh' }),
    )
    const { user } = renderApp(<RemoteModels provider={provider()} onRefreshed={() => {}} />)
    await user.click(screen.getByRole('button', { name: '刷新模型列表' }))
    await waitFor(() => expect(screen.getByText(/刷新失败/)).toBeTruthy())
    fail = false
    await user.click(screen.getByRole('button', { name: '刷新模型列表' }))
    await waitFor(() => expect(screen.queryByText(/刷新失败/)).toBeNull())
  })

  it('过期的列表与上次失败原因如实显示', () => {
    serve()
    renderApp(
      <RemoteModels
        provider={provider({
          remoteModels: {
            fetchedAt: Date.now() - 25 * 60 * 60 * 1000,
            status: 'stale',
            error: '网络失败',
          },
        })}
        onRefreshed={() => {}}
      />,
    )
    expect(screen.getByText('列表已超过 24 小时，建议刷新')).toBeTruthy()
    expect(screen.getByText('上次刷新失败：网络失败')).toBeTruthy()
    expect(screen.getByText(/上次刷新：/)).toBeTruthy()
  })

  it('未接入的型号只在核对结果里显示，刷新同时重载配置与目录', async () => {
    serve()
    const id = 'doubao-seedance-2-6-flash-261215'
    const calls: string[] = []
    const view = renderApp(
      <RemoteModels
        provider={provider({ remoteModelsScope: [] })}
        unmatched={[id]}
        onConfigReload={() => calls.push('config')}
        onRefreshed={() => {
          calls.push('catalog')
        }}
      />,
    )
    expect(screen.getByText(/本渠道未接入的模型/)).toBeTruthy()
    expect(screen.getByText(/等应用更新后才能选/)).toBeTruthy()
    await view.user.click(screen.getByText(/本渠道未接入的模型/))
    expect(screen.getByText(id).tagName).toBe('LI')
    expect(screen.queryByRole('option')).toBeNull()
    await view.user.click(screen.getByRole('button', { name: '刷新模型列表' }))
    await waitFor(() => expect(calls).toEqual(['config', 'catalog']))
  })

  it('后台拉取进行中显示「拉取中」，完成视图不再显示', () => {
    serve()
    const pulling = renderApp(<RemoteModels provider={provider()} pending onRefreshed={() => {}} />)
    expect(pulling.container.textContent).toContain('正在后台拉取模型列表')
    const done = renderApp(
      <RemoteModels
        provider={provider({ remoteModels: { fetchedAt: Date.now(), status: 'fresh' } })}
        onRefreshed={() => {}}
      />,
    )
    expect(done.container.textContent).not.toContain('正在后台拉取模型列表')
  })

  it('awaitRemoteModelsSettled：轮询到 pending 消失为止，超时也带回最后视图', async () => {
    serve()
    const views: Array<Partial<ProviderConfigView> | undefined> = [
      { remoteModelsPending: true },
      { remoteModelsPending: true },
      {},
    ]
    let calls = 0
    const settled = await awaitRemoteModelsSettled('acme/x', {
      attempts: 5,
      delayMs: 0,
      getConfig: async () => views[Math.min(calls++, views.length - 1)],
    })
    expect(calls).toBe(3)
    expect(settled).toEqual({})
    calls = 0
    // 超时不再返回 null：带回最后一次视图（仍 pending），调用方据此刷新目录
    const timeout = await awaitRemoteModelsSettled('acme/x', {
      attempts: 2,
      delayMs: 0,
      getConfig: async () => ({ remoteModelsPending: true }),
    })
    expect(timeout).toEqual({ remoteModelsPending: true })
  })

  it('awaitRemoteModelsSettled：默认轮询窗口覆盖服务端拉取超时并留余量', async () => {
    serve()
    let calls = 0
    await awaitRemoteModelsSettled('acme/x', {
      delayMs: 0,
      getConfig: async () => {
        calls += 1
        return { remoteModelsPending: true }
      },
    })
    // 轮询总窗口 = (次数 - 1) × 间隔，须不小于服务端超时并留余量
    expect((calls - 1) * 1500).toBeGreaterThanOrEqual(REMOTE_MODELS_PULL_TIMEOUT_MS * 1.2)
  })

  it('awaitRemoteModelsSettled：中止后立即停止，不再发起新的读取', async () => {
    serve()
    const controller = new AbortController()
    let calls = 0
    const pending = awaitRemoteModelsSettled('acme/x', {
      delayMs: 0,
      signal: controller.signal,
      getConfig: async () => {
        calls += 1
        controller.abort()
        return { remoteModelsPending: true }
      },
    })
    const result = await pending
    expect(result).toBeNull()
    expect(calls).toBe(1)
  })
})
