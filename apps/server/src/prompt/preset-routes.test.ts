import { builtinPreset } from '@plein/nodes'
import type { Catalog, PresetChangeResult } from '@plein/protocol'
import { Hono } from 'hono'
import { describe, expect, it } from 'vite-plus/test'
import type { Server } from '../app'
import type { AuthEnv } from '../auth'
import { bootServer, request } from '../testing'
import { presetRoutes } from './preset-routes'

const style = {
  kind: 'style',
  title: '雾中蓝晒',
  template: '蓝晒印相，纸面留白',
  colors: ['#061332', '#434582', '#aabbcc'],
}
const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })
const change = (server: Server, body: unknown) => request(server, '/api/presets', post(body))
const list = async (server: Server) =>
  (await (await request(server, '/api/catalog')).json()) as Catalog
const save = async (server: Server, body: unknown) => {
  const response = await change(server, body)
  expect(response.status).toBe(200)
  return (await response.json()) as PresetChangeResult
}

describe('个人创作预设', () => {
  it('组合校验账号目录与类别，使用中的子项不会被删除，解除绑定后可删', async () => {
    const { server } = await bootServer()
    const item = await save(server, { action: 'create', content: style })
    const create = (picks: Record<string, string>) => ({
      action: 'create',
      content: { kind: 'bundle', title: '江南水巷', template: '', bundle: { picks } },
    })
    expect((await change(server, create({ style: 'personal/other-account' }))).status).toBe(400)
    expect((await change(server, create({ weather: item.id }))).status).toBe(400)
    const bundle = await save(server, create({ style: item.id, weather: 'plein/weather-mist' }))
    const del = { action: 'remove', id: item.id, revision: item.presetEdits[0]!.revision }
    const conflict = await change(server, del)
    expect(conflict.status).toBe(400)
    expect(await conflict.text()).toContain('江南水巷')
    await save(server, {
      action: 'remove',
      id: bundle.id,
      revision: bundle.presetEdits.find((p) => p.id === bundle.id)!.revision,
    })
    expect((await save(server, del)).presetEdits).toEqual([])
  })

  it('新增、重启、改名与删除保留同一标识，旧版本不能覆盖新内容', async () => {
    const first = await bootServer()
    const { id, presetEdits } = await save(first.server, { action: 'create', content: style })
    expect(presetEdits).toMatchObject([{ id, ...style }])
    const revision = presetEdits[0]!.revision
    await first.close()
    const { server } = await bootServer({ dataDir: first.dataDir })
    const catalog = await list(server)
    expect(catalog.presetEdits).toEqual(presetEdits)
    expect(catalog.prompts.find((p) => p.id === id)).toMatchObject({
      title: style.title,
      template: style.template,
      slot: 'style',
      appliesTo: ['image.generate', 'video.generate'],
    })
    const patch = { action: 'update', id, revision, content: { ...style, title: '蓝晒新版' } }
    const updated = await save(server, patch)
    expect(updated.id).toBe(id)
    expect((await change(server, patch)).status).toBe(409)
    expect((await change(server, { action: 'remove', id, revision })).status).toBe(409)
    const removed = await save(server, {
      action: 'remove',
      id,
      revision: updated.presetEdits[0]!.revision,
    })
    expect(removed.prompts.some((p) => p.id === id)).toBe(false)
    expect((await change(server, patch)).status).toBe(404)
  })

  it('编辑内置预设只影响当前账号，可恢复默认，改名后保留原名', async () => {
    const { server } = await bootServer()
    const id = 'plein/style-film'
    const original = builtinPreset(id)!
    const patch = { action: 'update', id, revision: null, content: style }
    const updated = await save(server, patch)
    expect((await list(server)).prompts.find((p) => p.id === id)?.template).toBe(style.template)
    expect(server.plugins.promptCatalog('other').prompts.find((p) => p.id === id)?.template).toBe(
      original.template,
    )
    expect((await change(server, patch)).status).toBe(409)
    expect(
      (await change(server, { action: 'create', content: { ...style, title: original.title } }))
        .status,
    ).toBe(400)
    const reset = await save(server, {
      action: 'remove',
      id,
      revision: updated.presetEdits[0]!.revision,
    })
    expect(reset.presetEdits).toEqual([])
    expect(reset.prompts.find((p) => p.id === id)?.template).toBe(original.template)
  })

  it('不同账号不能改动对方的自建项，只读成员不能写入', async () => {
    const { server } = await bootServer()
    const create = { action: 'create', content: style }
    const { id, presetEdits } = await save(server, create)
    const callAs = (owner: string, role: 'viewer' | 'owner', body: unknown) =>
      new Hono<AuthEnv>()
        .use('*', (c, next) => {
          c.set('principal', { id: owner, role })
          return next()
        })
        .route('/', presetRoutes(server.db, server.plugins))
        .request('/api/presets', post(body))
    const remove = { action: 'remove', id, revision: presetEdits[0]!.revision }
    expect((await callAs('other', 'owner', remove)).status).toBe(404)
    expect((await callAs('local', 'viewer', create)).status).toBe(403)
    expect((await callAs('local', 'viewer', remove)).status).toBe(403)
    expect(server.plugins.promptCatalog('other').presetEdits).toEqual([])
    expect((await list(server)).presetEdits).toEqual(presetEdits)
  })

  it('配方只投放到对应类型，摄影机设置只进入个人目录，写入拒绝非法参数和同类重名', async () => {
    const { server } = await bootServer()
    const recipe = {
      kind: 'image',
      title: '封面',
      template: '【主体】的剪影\n边缘留白',
      params: { count: 2, aspectRatio: '3:2' },
    }
    const result = await save(server, { action: 'create', content: recipe })
    expect(result.prompts.find((p) => p.id === result.id)).toMatchObject({
      template: recipe.template,
      params: recipe.params,
      appliesTo: ['image.generate'],
    })
    const lens = { kind: 'lens', title: '封面', template: '柔焦镜头，边缘晕开' }
    const second = await save(server, { action: 'create', content: lens })
    expect(second.prompts.some((p) => p.id === second.id)).toBe(false)
    for (const content of [
      { ...style, title: ' ' },
      { ...style, template: '  ' },
      { ...style, template: '换\n行' },
      { ...style, colors: ['red', 'blue', 'green'] },
      { ...style, params: recipe.params },
      { ...recipe, title: '其他', params: { model: 'example' } },
      { ...recipe, title: '其他', params: { count: 16 } },
      { ...recipe, kind: 'video', title: '其他', params: { count: 5 } },
      { ...recipe, title: ' 封面 ' },
    ])
      expect((await change(server, { action: 'create', content })).status).toBe(400)
    expect(
      (
        await change(server, {
          action: 'update',
          id: result.id,
          revision: result.presetEdits[0]!.revision,
          content: style,
        })
      ).status,
    ).toBe(400)
    expect((await list(server)).presetEdits).toHaveLength(2)
  })
})
