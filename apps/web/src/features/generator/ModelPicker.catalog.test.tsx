// @vitest-environment happy-dom
import type { Catalog } from '@plein/protocol'
import { describe, expect, it, vi } from 'vite-plus/test'
import { renderApp, screen } from '../../testing/render'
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
