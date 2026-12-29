// @vitest-environment happy-dom
import { builtinPreset } from '@plein/nodes'
import type { Catalog, PresetChange } from '@plein/protocol'
import { expect, it } from 'vite-plus/test'
import { useCatalog } from '../../stores/catalog'
import { mockFetch } from '../../testing/fetch'
import {
  fireEvent,
  renderApp,
  resetStoreAfterEach,
  screen,
  waitFor,
  within,
} from '../../testing/render'
import { PresetManager } from './PresetManager'

resetStoreAfterEach(useCatalog)

const catalog: Catalog = {
  plugins: [],
  nodes: [],
  prompts: [],
  providers: [],
  templates: [],
  defaultModels: {},
}
const button = (name: string) => screen.getByRole('button', { name })

it('从创作页另存预设带入草稿，服务端拒绝重名后保留输入，重试成功立即进入个人列表', async () => {
  const received: PresetChange[] = []
  const template = '笔触疏朗，留白中带淡墨'
  const id = 'personal/ink'
  useCatalog.setState({ catalog })
  mockFetch(async (request) => {
    if (new URL(request.url).pathname !== '/api/presets') return
    const body = (await request.json()) as PresetChange
    received.push(body)
    if (received.length === 1)
      return Response.json({ error: 'invalid', message: '同名预设已存在' }, { status: 400 })
    if (body.action !== 'create') return
    return Response.json({
      id,
      prompts: [],
      presetEdits: [{ id, ...body.content, revision: 'v1' }],
    })
  })
  const { user } = renderApp(<PresetManager target={{ kind: 'style', template }} />)
  const field = screen.getByRole('textbox', { name: '预设名称' })
  await user.type(field, '水墨国风')
  await user.click(button('添加色样'))
  fireEvent.change(screen.getByLabelText('天空预览色'), { target: { value: '#bbccdd' } })
  await user.click(button('保存预设'))
  expect((await screen.findByRole('alert')).textContent).toContain('同名预设已存在')
  expect(screen.getByDisplayValue(template)).toBeDefined()
  await user.clear(field)
  await user.type(field, '素笺淡墨')
  await user.click(button('保存预设'))
  const mine = await screen.findByRole('region', { name: '我的预设' })
  expect(within(mine).getByText('素笺淡墨')).toBeDefined()
  expect(received[1]).toEqual({
    action: 'create',
    content: {
      kind: 'style',
      title: '素笺淡墨',
      template,
      colors: ['#bbccdd', '#647f95', '#2b4056'],
    },
  })
  // 退场动画尚未结束时，新编辑器不能继承上一条的类别、文字或色样。
  await user.click(button('光影'))
  await user.click(button('新建光影'))
  const light = within(screen.getByRole('dialog', { name: '新建光影' }))
  expect(light.getAllByRole('textbox').map((field) => (field as HTMLInputElement).value)).toEqual([
    '',
    '',
  ])
  expect(light.queryByText('移除色样')).toBeNull()
})

it('其他窗口更新内置项后，冲突草稿可以另存，保留对方的版本', async () => {
  const original = builtinPreset('plein/style-film')!
  const changed = { ...original, template: '其他窗口保存的画风', revision: 'new' }
  const calls: PresetChange[] = []
  useCatalog.setState({ catalog })
  mockFetch(async (request) => {
    const path = new URL(request.url).pathname
    if (path === '/api/catalog') return Response.json({ ...catalog, presetEdits: [changed] })
    if (path !== '/api/presets') return
    const body = (await request.json()) as PresetChange
    calls.push(body)
    if (body.action === 'update')
      return Response.json({ error: 'conflict', message: '其他窗口已更改' }, { status: 409 })
    if (body.action !== 'create') return
    return Response.json({
      id: 'personal/film',
      prompts: [],
      presetEdits: [changed, { ...body.content, id: 'personal/film', revision: 'copy' }],
    })
  })
  const { user } = renderApp(<PresetManager />)
  await user.click(button('编辑「电影胶片」'))
  const field = screen.getByRole('textbox', { name: '预设提示词' })
  await user.clear(field)
  await user.type(field, '暗调胶片，保留颗粒')
  await user.click(button('保存预设'))
  await screen.findByText('其他窗口已更改')
  const name = screen.getByRole('textbox', { name: '预设名称' })
  await user.clear(name)
  await user.type(name, '自己的胶片')
  await user.click(button('另存为新预设'))
  await waitFor(() => expect(button('编辑「自己的胶片」')).toBeDefined())
  expect(screen.getByText(changed.template)).toBeDefined()
  expect(calls).toEqual([
    expect.objectContaining({ action: 'update', id: original.id, revision: null }),
    {
      action: 'create',
      content: {
        kind: 'style',
        title: '自己的胶片',
        template: '暗调胶片，保留颗粒',
        colors: original.colors,
      },
    },
  ])
})
