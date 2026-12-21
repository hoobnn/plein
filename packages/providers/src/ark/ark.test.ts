import { describeProvider } from '@plein/plugin-sdk'
import { describe, expect, it } from 'vite-plus/test'
import { fakeContext, sse } from '../testing'
import { arkPlanProvider, arkProvider } from './index'

const harness = (replies?: unknown[]) => fakeContext(arkProvider, replies)

const CHAT = 'doubao-seed-2-1-pro-260915'
const IMAGE = 'doubao-seedream-5-0-pro-260628'
const VIDEO = 'doubao-seedance-2-5-260628'
const ref = { assetId: 'local-image', kind: 'image' as const }
/** 对话的 SSE 回复：frames 依次是 chat.completion.chunk */
const chatSse = (frames: unknown[], done = true) =>
  sse(
    `${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`,
  )
const say = (content: string, usage?: unknown) =>
  chatSse([
    { choices: [{ index: 0, delta: { role: 'assistant', content } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(usage ? { usage } : {}) },
  ])

describe('火山方舟 Provider HTTP 契约（不调用云端）', () => {
  it('classifies unactivated models as authorization failures rather than malformed inputs', async () => {
    const { ctx } = harness([
      Response.json(
        { error: { code: 'ModelNotOpen', message: 'Model service not activated' } },
        { status: 404 },
      ),
    ])
    await expect(
      arkProvider.submit(
        { capability: 'image.generate', model: IMAGE, input: { prompt: 'apple' } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'auth', retryable: false })
  })
  it('连接测试只查询任务列表，不触发生成计费', async () => {
    const { ctx, fetch } = harness([{ items: [] }])
    await arkProvider.test!(ctx)
    expect(fetch).toHaveBeenCalledWith(
      'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks?page_size=1',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
        signal: ctx.signal,
      }),
    )
    expect(fetch.mock.calls[0]?.[1]?.body).toBeUndefined()
  })

  it('对话图片经资产权限读入后使用 data URL，传递 JSON Schema 并归一化用量', async () => {
    const { ctx, body } = harness([
      say('{"answer":42}', { prompt_tokens: 3, completion_tokens: 8 }),
    ])
    const schema = { type: 'object', properties: { answer: { type: 'integer' } } }
    const result = await arkProvider.submit(
      {
        capability: 'text.chat',
        model: CHAT,
        input: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'hello' },
                { type: 'image', image: ref },
              ],
            },
          ],
          jsonSchema: schema,
          temperature: 0.2,
          maxTokens: 100,
        },
      },
      ctx,
    )
    expect(body()).toMatchObject({
      model: CHAT,
      stream: true,
      temperature: 0.2,
      max_tokens: 100,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hello' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
          ],
        },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'modelbay_output', schema, strict: true },
      },
    })
    expect(result).toEqual({
      state: 'succeeded',
      outputs: [{ type: 'json', value: { answer: 42 } }],
      usage: { inputTokens: 3, outputTokens: 8 },
    })
  })

  it('目录并存新旧 Pro 与快速迭代模型，停止新购的 Seedream 保留弃用标记', () => {
    expect(arkProvider.models.find((m) => m.id === 'doubao-seed-2-1-pro-260628')).toBeDefined()
    expect(arkProvider.models.find((m) => m.id === 'doubao-seed-evolving')?.features).toContain(
      'tools',
    )
    expect(arkProvider.models.find((m) => m.id === 'doubao-seedream-5-0-260128')).toMatchObject({
      deprecated: true,
    })
  })

  it('Seed 2.1 与 Evolving 声明 vision，图片输入不再被误挡', () => {
    for (const id of [
      'doubao-seed-2-1-pro-260628',
      'doubao-seed-2-1-pro-260915',
      'doubao-seed-2-1-lite-260915',
      'doubao-seed-2-1-turbo-260628',
      'doubao-seed-evolving',
    ]) {
      expect(arkProvider.models.find((m) => m.id === id)?.features).toContain('vision')
    }
  })

  it('豆包对话模型声明工具能力：工具声明随请求发送，模型的工具调用原样交回', async () => {
    expect(arkProvider.models.find((m) => m.id === CHAT)?.features).toContain('tools')
    const { ctx, body } = harness([
      chatSse([
        {
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'get_canvas', arguments: '{"depth":1}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]),
    ])
    const parameters = { type: 'object', properties: { depth: { type: 'integer' } } }
    const result = await arkProvider.submit(
      {
        capability: 'text.chat',
        model: CHAT,
        input: {
          messages: [{ role: 'user', content: '画布上有什么' }],
          tools: [{ name: 'get_canvas', description: '读画布', parameters }],
        },
      },
      ctx,
    )
    expect(body()).toMatchObject({
      tools: [{ type: 'function', function: { name: 'get_canvas', parameters } }],
      tool_choice: 'auto',
    })
    expect(result).toMatchObject({
      state: 'succeeded',
      outputs: [
        {
          type: 'tool_calls',
          calls: [{ id: 'call_1', name: 'get_canvas', arguments: { depth: 1 } }],
        },
      ],
    })
  })

  it('对话流没有以 [DONE] 结束视为中断', async () => {
    const { ctx } = harness([
      chatSse([{ choices: [{ index: 0, delta: { role: 'assistant', content: '半截' } }] }], false),
    ])
    await expect(
      arkProvider.submit(
        {
          capability: 'text.chat',
          model: CHAT,
          input: { messages: [{ role: 'user', content: 'hello' }] },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'unknown' })
  })

  it('存量设置中的 Endpoint 不能让自定义模型重新进入提交路径', async () => {
    const { ctx, fetch } = harness()
    Object.assign(ctx.settings, { customChatModel: 'ep-custom-chat' })
    await expect(
      arkProvider.submit(
        {
          capability: 'text.chat',
          model: 'custom-chat',
          input: { messages: [{ role: 'user', content: 'hello' }] },
        },
        ctx,
      ),
    ).rejects.toThrow('未接入')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('图片请求不发送本机 URL；解码 b64_json 到资产输出', async () => {
    const { ctx, body } = harness([{ data: [{ b64_json: 'AQID', output_format: 'png' }] }])
    const result = await arkProvider.submit(
      {
        capability: 'image.generate',
        model: IMAGE,
        input: { prompt: 'cat', references: [ref], width: 1024, height: 1024 },
      },
      ctx,
    )
    expect(body()).toMatchObject({
      model: IMAGE,
      prompt: 'cat',
      image: 'data:image/png;base64,AQID',
      size: '1024x1024',
      response_format: 'b64_json',
      watermark: false,
    })
    expect(result).toMatchObject({
      state: 'succeeded',
      outputs: [{ type: 'file', kind: 'image', mime: 'image/png', data: Buffer.from([1, 2, 3]) }],
      usage: { images: 1 },
    })
  })

  it('参考图超限时说明所选模型的实际上限', async () => {
    const { ctx, fetch } = harness([])
    await expect(
      arkProvider.submit(
        {
          capability: 'image.generate',
          model: IMAGE,
          input: { prompt: 'cat', references: Array.from({ length: 11 }, () => ref) },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input', message: '所选模型最多接受 10 张参考图' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([true, false])('图片保留显式水印设置 %s', async (watermark) => {
    const { ctx, body } = harness([{ data: [{ b64_json: 'AQID' }] }])
    await arkProvider.submit(
      {
        capability: 'image.generate',
        model: IMAGE,
        input: { prompt: 'cat', extra: { watermark } },
      },
      ctx,
    )
    expect(body().watermark).toBe(watermark)
  })

  it.each([
    [IMAGE, '16:9', '2720x1536'],
    [IMAGE, '9:16', '1536x2720'],
    [IMAGE, '1:1', '2048x2048'],
    [IMAGE, '4:3', '2352x1760'],
    [IMAGE, '3:4', '1760x2352'],
    ['doubao-seedream-5-0-flash-260915', '16:9', '2720x1536'],
    ['doubao-seedream-5-0-260128', '16:9', '2720x1536'],
  ])(
    '核心 image executor payload 的 %s / %s 映射为官方 size %s',
    async (model, aspectRatio, size) => {
      const { ctx, body } = harness([{ data: [{ b64_json: 'AQID' }] }])
      await arkProvider.submit(
        {
          capability: 'image.generate',
          model,
          input: { prompt: 'cat', references: [], count: 1, extra: { aspectRatio } },
        },
        ctx,
      )
      expect(body().size).toBe(size)
      expect(body()).not.toHaveProperty('aspectRatio')
    },
  )

  it('16:9 留空分辨率与显式 2K 提交同一尺寸', async () => {
    const submit = async (resolution?: string) => {
      const { ctx, body } = harness([{ data: [{ b64_json: 'AQID' }] }])
      await arkProvider.submit(
        {
          capability: 'image.generate',
          model: IMAGE,
          input: {
            prompt: 'cat',
            ...(resolution ? { resolution } : {}),
            extra: { aspectRatio: '16:9' },
          },
        },
        ctx,
      )
      return body().size
    }
    expect(await submit()).toBe('2720x1536')
    expect(await submit('2K')).toBe('2720x1536')
  })

  it('智能画幅未选分辨率时使用模型声明的默认档位', async () => {
    for (const id of [IMAGE, 'doubao-seedream-5-0-flash-260915', 'doubao-seedream-5-0-260128'])
      expect(arkProvider.models.find((model) => model.id === id)?.limits?.defaultResolution).toBe(
        '2K',
      )
    const { ctx, body } = harness([{ data: [{ b64_json: 'AQID' }] }])
    await arkProvider.submit(
      {
        capability: 'image.generate',
        model: IMAGE,
        input: { prompt: 'cat', extra: { aspectRatio: 'auto' } },
      },
      ctx,
    )
    expect(body().size).toBe('2K')
  })

  it.each([
    [IMAGE, '1K', '16:9', '1360x768'],
    [IMAGE, '2K', '9:16', '1536x2720'],
    ['doubao-seedream-5-0-260128', '4K', '1:1', '4096x4096'],
  ])('%s 的分辨率 %s 按画幅 %s 换算为 %s', async (model, resolution, aspectRatio, size) => {
    const { ctx, body } = harness([{ data: [{ b64_json: 'AQID' }] }])
    await arkProvider.submit(
      {
        capability: 'image.generate',
        model,
        input: { prompt: 'cat', resolution, extra: { aspectRatio } },
      },
      ctx,
    )
    expect(body().size).toBe(size)
  })

  it('模型不支持的分辨率直接报错', async () => {
    const { ctx, fetch } = harness([])
    await expect(
      arkProvider.submit(
        {
          capability: 'image.generate',
          model: IMAGE,
          input: { prompt: 'cat', resolution: '4K', extra: { aspectRatio: '16:9' } },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('明确的 extra.size 优先于通用 aspectRatio / width / height', async () => {
    const { ctx, body } = harness([{ data: [{ b64_json: 'AQID' }] }])
    await arkProvider.submit(
      {
        capability: 'image.generate',
        model: IMAGE,
        input: {
          prompt: 'cat',
          width: 1024,
          height: 1024,
          extra: { aspectRatio: '16:9', size: '1.5K' },
        },
      },
      ctx,
    )
    expect(body().size).toBe('1.5K')
    expect(body()).not.toHaveProperty('aspectRatio')
  })

  it('提交报错和失败任务的错误文本不包含密钥', async () => {
    const { ctx } = harness([
      Response.json(
        { error: { code: 'InvalidParameter', message: 'test-secret bad test-secret' } },
        { status: 400 },
      ),
      {
        status: 'failed',
        error: { code: 'ServiceUnavailable', message: 'test-secret service unavailable' },
      },
    ])
    await expect(
      arkProvider.submit(
        { capability: 'video.generate', model: VIDEO, input: { prompt: 'cat' } },
        ctx,
      ),
    ).rejects.toMatchObject({ message: '[redacted] bad [redacted]' })
    expect(await arkProvider.poll!('id', ctx)).toMatchObject({
      state: 'failed',
      error: { message: '[redacted] service unavailable' },
    })
  })

  it('组图只为 Lite 构造官方 sequential 参数，不重复发起多次生成', async () => {
    const { ctx, body, fetch } = harness([{ data: [{ b64_json: 'AQID' }] }])
    await arkProvider.submit(
      {
        capability: 'image.generate',
        model: 'doubao-seedream-5-0-260128',
        input: { prompt: 'cat', count: 3 },
      },
      ctx,
    )
    expect(body()).toMatchObject({
      sequential_image_generation: 'auto',
      sequential_image_generation_options: { max_images: 3 },
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(
      arkProvider.submit(
        { capability: 'image.generate', model: IMAGE, input: { prompt: 'cat', count: 2 } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('视频首尾帧为图片 data URL，使用 adaptive 比例并保留远端 ID', async () => {
    const { ctx, body, fetch } = harness([{ id: 'cgt-123' }])
    const result = await arkProvider.submit(
      {
        capability: 'video.generate',
        model: VIDEO,
        input: { prompt: 'cat runs', firstFrame: ref, lastFrame: ref, duration: 5 },
      },
      ctx,
    )
    expect(body()).toMatchObject({
      model: VIDEO,
      ratio: 'adaptive',
      resolution: '720p',
      duration: 5,
      content: [
        { type: 'text', text: 'cat runs' },
        {
          role: 'first_frame',
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,AQID' },
        },
        { role: 'last_frame', type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      ],
    })
    expect(result).toEqual({ state: 'pending', remoteId: 'cgt-123', pollAfterMs: 5000 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('无效视频参数和非图片本地参考在计费请求前失败', async () => {
    const { ctx, fetch } = harness()
    for (const input of [
      { prompt: 'cat', duration: 1 },
      { prompt: 'cat', seed: 1 },
      { prompt: 'cat', firstFrame: ref, references: [ref] },
      { prompt: 'cat', references: [{ assetId: 'local-video', kind: 'video' as const }] },
      {
        prompt: 'cat',
        extra: {
          content: [{ type: 'video_url', video_url: { url: 'http://localhost/private.mp4' } }],
        },
      },
    ]) {
      await expect(
        arkProvider.submit({ capability: 'video.generate', model: VIDEO, input }, ctx),
      ).rejects.toMatchObject({ code: 'invalid_input' })
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('轮询跨进程只依赖 remoteId，支持 pending、成功、失败及取消状态', async () => {
    const { ctx, fetch } = harness([
      { status: 'running' },
      {
        status: 'succeeded',
        content: { video_url: 'https://result.tos-cn-beijing.volces.com/clip.mp4' },
        duration: 5,
        usage: { completion_tokens: 100 },
      },
      { status: 'failed', error: { code: 'ContentPolicyViolation', message: 'content policy' } },
      { status: 'cancelled' },
    ])
    expect(await arkProvider.poll!('id/escaped', ctx)).toEqual({
      state: 'pending',
      pollAfterMs: 5000,
      remote: 'running',
    })
    expect(fetch.mock.calls[0]?.[0]).toContain('id%2Fescaped')
    expect(await arkProvider.poll!('id', ctx)).toMatchObject({
      state: 'succeeded',
      outputs: [{ kind: 'video', mime: 'video/mp4' }],
      usage: { seconds: 5, outputTokens: 100 },
    })
    expect(await arkProvider.poll!('id', ctx)).toMatchObject({
      state: 'failed',
      error: { code: 'content_policy', retryable: false },
    })
    expect(await arkProvider.poll!('id', ctx)).toMatchObject({
      state: 'failed',
      error: { code: 'cancelled', retryable: false },
    })
  })

  it('开了返回尾帧时多输出一张尾帧图片', async () => {
    const { ctx } = harness([
      {
        status: 'succeeded',
        content: {
          video_url: 'https://result.tos-cn-beijing.volces.com/clip.mp4',
          last_frame_url: 'https://result.tos-cn-beijing.volces.com/last.jpeg',
        },
      },
    ])
    expect(await arkProvider.poll!('id', ctx)).toMatchObject({
      state: 'succeeded',
      outputs: [
        { kind: 'video', mime: 'video/mp4' },
        {
          kind: 'image',
          mime: 'image/jpeg',
          url: 'https://result.tos-cn-beijing.volces.com/last.jpeg',
        },
      ],
    })
  })

  it('Seedance 声明 4–30 秒时长且不支持 seed', () => {
    const seedance = describeProvider(arkProvider, 'volc/ark').models.find((m) => m.id === VIDEO)!
    expect(seedance.limits).toMatchObject({ duration: { min: 4, max: 30 }, seed: false })
  })

  it('Seedream 5.0 全系声明不支持 seed，并声明自定义尺寸范围', () => {
    const models = describeProvider(arkProvider, 'volc/ark').models
    for (const id of ['doubao-seedream-5-0-pro-260628', 'doubao-seedream-5-0-flash-260915']) {
      expect(models.find((model) => model.id === id)?.limits).toMatchObject({
        seed: false,
        image: {
          size: { minPixels: 921600, maxPixels: 4624220, minRatio: 1 / 16, maxRatio: 16 },
        },
      })
    }
    expect(models.find((model) => model.id === 'doubao-seedream-5-0-260128')?.limits).toMatchObject(
      {
        seed: false,
        image: {
          maxTotalImages: 15,
          size: { minPixels: 3686400, maxPixels: 16777216 },
        },
      },
    )
  })

  it('取消仅删除 queued 任务，避免 DELETE 成功任务导致产物记录丢失', async () => {
    const { ctx, fetch } = harness([
      { status: 'queued' },
      {},
      { status: 'succeeded' },
      { status: 'running' },
    ])
    await arkProvider.cancel!('id', ctx)
    expect(fetch.mock.calls[1]?.[1]?.method).toBe('DELETE')
    await arkProvider.cancel!('id', ctx)
    await expect(arkProvider.cancel!('id', ctx)).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it.each([
    [401, 'Unauthorized', 'auth'],
    [402, 'InsufficientBalance', 'quota'],
    [429, 'RateLimitExceeded', 'rate_limit'],
    [400, 'InvalidParameter', 'invalid_input'],
    [400, 'ContentPolicyViolation', 'content_policy'],
    [503, 'ServerOverloaded', 'unavailable'],
    [504, 'Timeout', 'timeout'],
  ] as const)('归一化 HTTP %i / %s → %s', async (status, code, normalized) => {
    const { ctx } = harness([Response.json({ error: { code, message: code } }, { status })])
    await expect(arkProvider.test!(ctx)).rejects.toMatchObject({ code: normalized })
  })

  it('提交遇 503 不可重试，轮询遇 503 可重试，宿主据此续轮询', async () => {
    const busy = () =>
      Response.json({ error: { code: 'ServerOverloaded', message: 'busy' } }, { status: 503 })
    const { ctx, fetch } = harness([busy(), busy()])
    await expect(
      arkProvider.submit(
        { capability: 'video.generate', model: VIDEO, input: { prompt: 'cat' } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'unavailable', retryable: false })
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(arkProvider.poll!('id', ctx)).rejects.toMatchObject({
      code: 'unavailable',
      retryable: true,
    })
  })

  it('拒绝缺少 ID / 畸形 JSON 输出以及权限外的产物 URL', async () => {
    const { ctx } = harness([
      {},
      say('not JSON'),
      { status: 'succeeded', content: { video_url: 'http://127.0.0.1/private.mp4' } },
    ])
    await expect(
      arkProvider.submit(
        { capability: 'video.generate', model: VIDEO, input: { prompt: 'cat' } },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'unknown' })
    await expect(
      arkProvider.submit(
        {
          capability: 'text.chat',
          model: CHAT,
          input: { messages: [{ role: 'user', content: 'hello' }], jsonSchema: {} },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'unknown' })
    await expect(arkProvider.poll!('id', ctx)).rejects.toMatchObject({ code: 'unknown' })
  })
})

// 网关响应没有明确未受理合同；不能只禁止自动重试却丢掉受理未知。
it.each([408, 500, 502, 503, 504])(
  'POST HTTP %i 的 HTML / JSON 网关响应保留 unknown',
  async (status) => {
    for (const response of [
      new Response('<html>gateway</html>', { status }),
      Response.json({ error: { message: 'gateway' } }, { status }),
    ]) {
      const { ctx, fetch } = harness([response])
      await expect(
        arkProvider.submit(
          { capability: 'video.generate', model: VIDEO, input: { prompt: 'local' } },
          ctx,
        ),
      ).rejects.toMatchObject({ outcome: 'unknown', retryable: false })
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  },
)

describe('Agent Plan 套餐（volc/ark-plan）', () => {
  const plan = (replies?: unknown[]) =>
    fakeContext(arkPlanProvider, replies, { secret: { ARK_AGENT_PLAN_API_KEY: 'plan-secret' } })
  const headers = {
    Authorization: 'Bearer plan-secret',
    'Content-Type': 'application/json',
  }

  it('列出套餐图片、视频、Agent 对话及语音模型', () => {
    const ids = describeProvider(arkPlanProvider, 'volc/ark-plan').models.map((m) => m.id)
    expect(ids).toContain(IMAGE)
    expect(ids).toContain(VIDEO)
    expect(ids).not.toContain(CHAT)
    expect(ids).not.toContain('custom-chat')
    expect(ids).toContain('doubao-seed-tts-2.0')
    expect(ids).toContain('doubao-seed-asr-2.0')
    expect(ids).not.toContain('doubao-seedream-5-0-260128')
  })

  it('内置 Agent 文本使用套餐 Key 和专属对话路径，普通文本调用被拦截', async () => {
    const { ctx, fetch, body } = plan([say('hello')])
    const request = {
      capability: 'text.chat' as const,
      model: 'doubao-seed-2.1-pro',
      input: { messages: [{ role: 'user' as const, content: 'hi' }] },
    }
    await expect(arkPlanProvider.submit(request, ctx)).rejects.toMatchObject({
      code: 'invalid_input',
    })
    expect(fetch).not.toHaveBeenCalled()
    const result = await arkPlanProvider.submit({ ...request, usage: 'agent' }, ctx)
    expect(result).toMatchObject({ state: 'succeeded', outputs: [{ type: 'text', text: 'hello' }] })
    expect(fetch).toHaveBeenCalledWith(
      'https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions',
      expect.objectContaining({ headers }),
    )
    expect(body().model).toBe('doubao-seed-2.1-pro')
  })

  it('套餐工具调用原样保存并回传思考摘要和加密续传内容', async () => {
    const { ctx, body } = plan([
      chatSse([
        {
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                reasoning_content: '摘要',
                encrypted_content: 'opaque',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call1',
                    type: 'function',
                    function: { name: 'get_canvas', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]),
      say('done'),
    ])
    const model = 'doubao-seed-2.1-pro'
    const messages = [{ role: 'user' as const, content: 'hi' }]
    const result = await arkPlanProvider.submit(
      {
        capability: 'text.chat',
        model,
        usage: 'agent',
        input: {
          messages,
          tools: [
            {
              name: 'get_canvas',
              description: '读画布',
              parameters: { type: 'object', properties: {} },
            },
          ],
        },
      },
      ctx,
    )
    if (result.state !== 'succeeded') throw new Error('expected success')
    const output = result.outputs.find((o) => o.type === 'tool_calls')
    if (output?.type !== 'tool_calls') throw new Error('expected tool calls')
    expect(output.continuation).toEqual({
      model,
      reasoningContent: '摘要',
      encryptedContent: 'opaque',
    })
    await arkPlanProvider.submit(
      {
        capability: 'text.chat',
        model,
        usage: 'agent',
        input: {
          messages: [
            ...messages,
            {
              role: 'assistant',
              content: '',
              toolCalls: output.calls,
              continuation: output.continuation,
            },
            { role: 'tool', content: '{}', toolCallId: 'call1', toolName: 'get_canvas' },
          ],
        },
      },
      ctx,
    )
    expect(body(1).messages[1]).toMatchObject({
      reasoning_content: '摘要',
      encrypted_content: 'opaque',
    })
  })

  it('TTS 使用套餐专属路径与 Key，拼接完整音频', async () => {
    const { ctx, fetch, body } = plan([new Response('{"code":0,"data":"AQID"}\n{"code":20000000}')])
    const result = await arkPlanProvider.submit(
      { capability: 'audio.speech', model: 'doubao-seed-tts-2.0', input: { text: '你好' } },
      ctx,
    )
    expect(fetch).toHaveBeenCalledWith(
      'https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional',
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Api-Key': 'plan-secret',
          'X-Api-Resource-Id': 'seed-tts-2.0',
        }),
      }),
    )
    expect(body()).toMatchObject({
      req_params: { speaker: 'zh_female_vv_uranus_bigtts', text: '你好' },
    })
    if (result.state !== 'succeeded') throw new Error('expected success')
    expect(result.outputs[0]).toMatchObject({ type: 'file', data: Buffer.from([1, 2, 3]) })
  })

  it('图片走专属数据面、专属 Key 和套餐模型名', async () => {
    const { ctx, fetch, body } = plan([{ data: [{ b64_json: 'AQID' }] }])
    await arkPlanProvider.submit(
      { capability: 'image.generate', model: IMAGE, input: { prompt: 'apple' } },
      ctx,
    )
    expect(fetch).toHaveBeenCalledWith(
      'https://ark.cn-beijing.volces.com/api/plan/v3/images/generations',
      expect.objectContaining({ headers }),
    )
    expect(body().model).toBe('doubao-seedream-5.0-pro')
  })

  it('视频提交与轮询都在套餐数据面', async () => {
    const { ctx, fetch, body } = plan([{ id: 'cgt-1' }, { id: 'cgt-1', status: 'running' }])
    const submitted = await arkPlanProvider.submit(
      { capability: 'video.generate', model: VIDEO, input: { prompt: 'sea' } },
      ctx,
    )
    expect(body().model).toBe('doubao-seedance-2.5')
    expect(submitted).toMatchObject({ remoteId: 'cgt-1' })
    await arkPlanProvider.poll!('cgt-1', ctx)
    expect(fetch).toHaveBeenLastCalledWith(
      'https://ark.cn-beijing.volces.com/api/plan/v3/contents/generations/tasks/cgt-1',
      expect.objectContaining({ method: 'GET', headers }),
    )
  })

  it.each([
    ['text.chat', CHAT, { messages: [{ role: 'user', content: 'hi' }] }],
    ['image.generate', 'doubao-seedream-5-0-260128', { prompt: 'apple' }],
    ['video.generate', VIDEO, { prompt: 'sea', extra: { draft: true }, resolution: '480p' }],
  ] as const)('套餐不支持的 %s / %s 在计费请求前失败', async (capability, model, input) => {
    const { ctx, fetch } = plan()
    await expect(
      arkPlanProvider.submit({ capability, model, input } as never, ctx),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('连接测试用专属 Key 查询套餐任务列表', async () => {
    const { ctx, fetch } = plan([{ items: [] }])
    await arkPlanProvider.test!(ctx)
    expect(fetch).toHaveBeenCalledWith(
      'https://ark.cn-beijing.volces.com/api/plan/v3/contents/generations/tasks?page_size=1',
      expect.objectContaining({ headers }),
    )
  })
})

describe('Seedance 输出格式与 Seedream 反向提示词', () => {
  it('Seedance 2.0 拒绝 MOV 输出，2.5 接受', async () => {
    const { ctx, fetch } = harness([])
    await expect(
      arkProvider.submit(
        {
          capability: 'video.generate',
          model: 'doubao-seedance-2-0-260128',
          input: { prompt: '海边', extra: { output_format: 'mov' } },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fetch).not.toHaveBeenCalled()
    const ok = harness([{ id: 'task-1' }])
    await expect(
      arkProvider.submit(
        {
          capability: 'video.generate',
          model: VIDEO,
          input: { prompt: '海边', extra: { output_format: 'mov' } },
        },
        ok.ctx,
      ),
    ).resolves.toMatchObject({ state: 'pending', remoteId: 'task-1' })
    expect(ok.body().output_format).toBe('mov')
  })

  it('Seedream 拒绝独立的反向提示词，不联网', async () => {
    const { ctx, fetch } = harness([])
    await expect(
      arkProvider.submit(
        {
          capability: 'image.generate',
          model: IMAGE,
          input: { prompt: '苹果', negativePrompt: '不要文字' },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(fetch).not.toHaveBeenCalled()
  })
})
