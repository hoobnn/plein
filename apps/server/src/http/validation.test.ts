import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, expectTypeOf, it, vi } from 'vite-plus/test'
import { z } from 'zod'
import { bootServer, createCanvas, request } from '../testing'
import { parseJsonBody, validationMessage } from './validation'

describe('校验失败文案', () => {
  it('写出字段名和原因，不把 zod 的 JSON 抛给用户', () => {
    const schema = z.object({
      baseURL: z.string().refine(() => false, '远端渠道必须使用 HTTPS；HTTP 仅支持 localhost'),
    })
    const result = schema.safeParse({ baseURL: 'http://x.example' })
    expect(result.success).toBe(false)
    const message = validationMessage(result.error!)
    expect(message).toBe('baseURL：远端渠道必须使用 HTTPS；HTTP 仅支持 localhost')
    expect(message).not.toContain('"code"')
    expect(message).not.toContain('\\n')
  })

  it('多个问题按字段逐条列出，重复的只留一条', () => {
    const schema = z.object({
      a: z.string().min(1, '不能为空'),
      b: z.number().int('必须是整数'),
    })
    const result = schema.safeParse({ a: '', b: 1.5 })
    expect(result.success).toBe(false)
    const message = validationMessage(result.error!)
    expect(message).toBe('a：不能为空；b：必须是整数')
  })

  it('没有字段名的问题只写原因，没有可用原因时给兜底文案', () => {
    const schema = z.string().refine(() => false, '整体不对')
    const result = schema.safeParse('x')
    expect(result.success).toBe(false)
    expect(validationMessage(result.error!)).toBe('整体不对')
    expect(validationMessage(result.error!, '参数不合法')).toBe('整体不对')
  })
})

it('必需正文将解码失败交给 schema 的 null 分支，并保留转换后的输出类型', async () => {
  const schema = z.object({ count: z.string().transform(Number) }).nullable()
  const req = (body?: string) => new Request('http://localhost/', { method: 'POST', body })
  for (const body of [undefined, '{', 'null']) {
    expect(await parseJsonBody(req(body), schema)).toEqual({ success: true, data: null })
  }
  const result = await parseJsonBody(req('{"count":"5"}'), schema)
  if (!result.success) throw result.error
  expectTypeOf(result.data).toEqualTypeOf<{ count: number } | null>()
  expect(result.data).toEqual({ count: 5 })
})

it('JSON 请求沿用各入口的空正文策略，解析失败不会误启动恢复', async () => {
  const { server } = await bootServer()
  const { id } = await createCanvas(server)
  const run = vi.spyOn(server.runs, 'runGroup').mockReturnValue({ groupId: 'mock-group', total: 0 })
  const recover = vi.spyOn(server.runs, 'recoverJob').mockReturnValue(null)
  const post = (path: string, body?: string) => request(server, path, { method: 'POST', body })
  const valid = JSON.stringify({ title: '  测试  ', force: true, nodes: [], action: 'dismiss' })
  // 创建画布允许显式 null，整组运行只给解码失败的正文补默认选项，任务列表要求显式传入 nodes。
  const cases = [
    { body: undefined, canvas: 201, group: 202, jobs: 400, recovery: 400 },
    { body: '{', canvas: 201, group: 202, jobs: 400, recovery: 400 },
    { body: 'null', canvas: 201, group: 400, jobs: 400, recovery: 400 },
    { body: 'false', canvas: 400, group: 400, jobs: 400, recovery: 400 },
    { body: valid, canvas: 201, group: 202, jobs: 200, recovery: 404 },
  ]
  for (const row of cases) {
    const canvas = await post('/api/canvases', row.body)
    const group = await post(`/api/canvases/${id}/frames/test/run`, row.body)
    const jobs = await post(`/api/canvases/${id}/jobs/latest`, row.body)
    const recovery = await post(`/api/canvases/${id}/jobs/test/recover`, row.body)
    expect([canvas.status, group.status, jobs.status, recovery.status]).toEqual([
      row.canvas,
      row.group,
      row.jobs,
      row.recovery,
    ])
    if (canvas.ok)
      expect(await canvas.json()).toMatchObject({
        title: row.body === valid ? '测试' : '未命名画布',
      })
    if (recovery.status === 400)
      expect(await recovery.json()).toMatchObject({ error: 'invalid', message: expect.any(String) })
  }
  expect(run.mock.calls.map(([, , , options]) => options)).toEqual([
    { force: false, video: false },
    { force: false, video: false },
    { force: true, video: false },
  ])
  expect(recover.mock.calls).toEqual([[id, 'test', 'local', { action: 'dismiss' }]])
  const foreign = await post('/api/canvases/missing/jobs/test/recover', '{')
  expect(foreign.status).toBe(404)
  expect(await foreign.json()).toEqual({ error: 'not_found', message: '画布不存在' })
})

it('路由通过共享入口将 HTTP 正文交给 Zod', () => {
  const source = fileURLToPath(new URL('../', import.meta.url))
  // 专用的 RPC 和需要读取原始值的处理器自行解码，只检查直接传给 schema 的写法。
  const direct = /\.safeParse\s*\(\s*\(?\s*await\s+[$\w]+\.req\.json\s*\(/
  const violations = globSync('**/*.ts', { cwd: source }).filter(
    (file) => !file.endsWith('.test.ts') && direct.test(readFileSync(join(source, file), 'utf8')),
  )
  expect(violations).toEqual([])
})
