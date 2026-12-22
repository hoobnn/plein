// @vitest-environment happy-dom
import type { Catalog } from '@plein/protocol'
import { describe, expect, it, vi } from 'vite-plus/test'
import { renderApp, screen, within } from '../../testing/render'
import type { NodeInfo } from '../../canvas/nodes'
import { ModelPicker } from './ModelPicker'

const catalog = (): Catalog => ({
  plugins: [],
  nodes: [],
  templates: [],
  prompts: [],
  defaultModels: {},
  providers: [
    {
      id: 'acme/x',
      plugin: 'acme/p',
      title: '测试平台',
      enabled: true,
      configured: true,
      credentialCount: 1,
      settingsSchema: {},
      secrets: [],
      models: [
        { id: 'agent', title: '套餐 Agent 对话', capabilities: ['text.chat'], agentOnly: true },
        { id: 'known', title: '内置对话', capabilities: ['text.chat'] },
        {
          id: 'structured',
          title: '结构化对话',
          capabilities: ['text.chat'],
          features: ['structured'],
        },
        { id: 'video', title: '支持的视频', capabilities: ['video.generate'], remote: 'available' },
      ],
    },
  ],
})

describe('ModelPicker 使用渠道声明', () => {
  it('画布只展示对应能力的普通模型，分镜必须有明确的结构化输出能力', async () => {
    const onChange = vi.fn()
    const view = renderApp(
      <ModelPicker
        value=""
        node={{ type: 'plein/storyboard', title: '分镜', capability: 'text.chat' } as NodeInfo}
        catalog={catalog()}
        onChange={onChange}
      />,
    )
    await view.user.click(screen.getByRole('button', { name: '模型' }))
    expect(screen.queryByRole('option', { name: /套餐.*Agent/ })).toBeNull()
    expect(screen.queryByRole('option', { name: /支持的视频/ })).toBeNull()
    expect(screen.getByRole('option', { name: /内置对话/ })).toHaveProperty('disabled', true)
    await view.user.click(screen.getByRole('option', { name: /结构化对话/ }))
    expect(onChange).toHaveBeenCalledWith('acme/x:structured')
  })

  it('平台有多家厂商的模型时按厂商分组，也能按厂商搜索', async () => {
    const data = catalog()
    data.providers[0]!.models = [
      { id: 'a1', title: '甲一', capabilities: ['video.generate'], vendor: '甲厂' },
      { id: 'b1', title: '乙一', capabilities: ['video.generate'], vendor: '乙厂' },
      { id: 'a2', title: '甲二', capabilities: ['video.generate'], vendor: '甲厂' },
    ]
    const view = renderApp(
      <ModelPicker
        value=""
        node={{ capability: 'video.generate' } as NodeInfo}
        catalog={data}
        onChange={vi.fn()}
      />,
    )
    await view.user.click(screen.getByRole('button', { name: '模型' }))
    const group = within(screen.getByRole('group', { name: '甲厂' }))
    expect(group.getAllByRole('option').map((item) => item.title)).toHaveLength(2)
    await view.user.type(screen.getByRole('textbox', { name: '搜索模型' }), '乙厂')
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })

  it('旧模型引用不自动替换，已收录的视频可以重新选择', async () => {
    const onChange = vi.fn()
    const view = renderApp(
      <ModelPicker
        value="plein/compatible:old"
        node={{ capability: 'video.generate' } as NodeInfo}
        catalog={catalog()}
        onChange={onChange}
      />,
    )
    expect(onChange).not.toHaveBeenCalled()
    await view.user.click(screen.getByRole('button', { name: '模型' }))
    await view.user.click(screen.getByRole('option', { name: /支持的视频/ }))
    expect(onChange).toHaveBeenCalledWith('acme/x:video')
  })
})
