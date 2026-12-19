import { describe, expect, it } from 'vite-plus/test'
import { fakeContext, sse } from '../testing'
import { bailianPlanProvider, qwenPlanProvider } from './token-plans'

import type { ProviderRequest } from '@plein/plugin-sdk'

const request: ProviderRequest<'text.chat'> = {
  model: 'qwen4-max',
  capability: 'text.chat',
  input: { messages: [{ role: 'user', content: 'hi' }] },
}

describe.each([
  [bailianPlanProvider, 'BAILIAN_TOKEN_PLAN_API_KEY', 'token-plan.cn-beijing.maas.aliyuncs.com'],
  [qwenPlanProvider, 'QWEN_TOKEN_PLAN_API_KEY', 'token-plan.maas.qianwenaiapi.com'],
] as const)('%s 套餐', (provider, key, domain) => {
  it('只列出可供小满调用的对话模型，并说明团队版限制', () => {
    expect(provider.models.every((m) => m.agentOnly && m.features?.includes('tools'))).toBe(true)
    expect(provider.models.map((m) => m.id)).not.toContain('qwen4-max-preview')
    expect(provider.models.find((m) => m.id === 'kimi-k3.1-pro')?.title).toContain('团队版')
  })

  it('普通节点和缺少专属密钥的对话在联网前失败', async () => {
    const { ctx, fetch } = fakeContext(provider, [], { secret: { DASHSCOPE_API_KEY: 'pay' } })
    await expect(provider.submit(request, ctx)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(provider.submit({ ...request, usage: 'agent' }, ctx)).rejects.toMatchObject({
      code: 'auth',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('配置检查不联网，内置智能体只走当前套餐域名和密钥', async () => {
    const { ctx, fetch } = fakeContext(
      provider,
      [
        sse(
          'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        ),
      ],
      { secret: { [key]: 'plan', DASHSCOPE_API_KEY: 'pay' } },
    )
    await provider.test?.(ctx)
    expect(fetch).not.toHaveBeenCalled()
    const result = await provider.submit({ ...request, usage: 'agent' }, ctx)
    expect(result).toMatchObject({ outputs: [{ type: 'text', text: '你好' }] })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(`https://${domain}/compatible-mode/v1/chat/completions`)
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer plan')
  })
})
