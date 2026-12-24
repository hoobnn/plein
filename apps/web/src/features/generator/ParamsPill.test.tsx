// @vitest-environment happy-dom
import { useState } from 'react'
import { expect, it, vi } from 'vite-plus/test'
import type { FieldSchema } from '../../canvas/nodes'
import { renderApp, screen } from '../../testing/render'
import { ParamsPill } from './ParamsPill'

it('历史字符串布尔值原样展示，显式选择写入布尔，默认与恢复不会混为 false', async () => {
  const changes = vi.fn()
  function Host() {
    const [value, setValue] = useState<Record<string, unknown>>({ watermark: 'false' })
    return (
      <ParamsPill
        fields={[]}
        rest={{}}
        params={{}}
        onChange={() => {}}
        options={{
          title: '图片参数',
          schema: { properties: { watermark: { type: 'boolean', title: '水印' } } },
          value,
          onChange: (next) => {
            changes(next)
            setValue(next)
          },
        }}
      />
    )
  }
  const { user } = renderApp(<Host />)
  await user.click(screen.getByRole('button', { name: '参数' }))
  await user.click(screen.getByRole('button', { name: '更多参数' }))
  const watermark = screen.getByRole('combobox', { name: '水印' })
  expect(watermark.textContent).toBe('false')
  await user.click(watermark)
  await user.click(screen.getByRole('option', { name: '关' }))
  expect(changes).toHaveBeenLastCalledWith({ watermark: false })
  await user.click(watermark)
  await user.click(screen.getByRole('option', { name: '默认' }))
  expect(changes).toHaveBeenLastCalledWith({})
  await user.click(watermark)
  await user.click(screen.getByRole('option', { name: '开' }))
  await user.click(screen.getByRole('button', { name: '恢复模型默认参数' }))
  expect(changes).toHaveBeenLastCalledWith({})
})

it('分辨率未选时在摘要和选项里显示模型默认值', async () => {
  const resolution: [string, FieldSchema] = [
    'resolution',
    {
      type: 'string',
      title: '分辨率',
      widget: 'resolution',
      enum: ['', '720p', '1080p'],
      labels: { '': '默认（720p）' },
      default: '',
    },
  ]
  const { user } = renderApp(
    <ParamsPill fields={[resolution]} rest={{}} params={{ resolution: '' }} onChange={() => {}} />,
  )
  const trigger = screen.getByRole('button', { name: '参数' })
  expect(trigger.textContent).toContain('默认（720p）')
  await user.click(trigger)
  expect(screen.getByRole('button', { name: '默认（720p）' }).getAttribute('aria-pressed')).toBe(
    'true',
  )
})

it('选项很多时摘要只写画幅、分辨率和改过的项，并带上名称', () => {
  const pick = (title: string, values: string[]): FieldSchema => ({
    type: 'string',
    title,
    enum: values,
    default: values[0],
  })
  renderApp(
    <ParamsPill
      aspect="aspectRatio"
      fields={[
        ['aspectRatio', pick('画幅', ['9:16', '16:9'])],
        ['resolution', pick('分辨率', ['1080p', '720p'])],
        ['subtitleStyle', pick('字幕样式', ['常规', '醒目'])],
        ['transition', pick('转场', ['无', '叠化'])],
      ]}
      rest={{ clipVolume: { type: 'number', title: '镜头原声音量', default: 1 } }}
      params={{
        aspectRatio: '9:16',
        resolution: '1080p',
        subtitleStyle: '常规',
        transition: '叠化',
        clipVolume: 0.5,
      }}
      onChange={() => {}}
    />,
  )
  expect(screen.getByRole('button', { name: '参数' }).textContent).toBe(
    '9:16 · 1080p · 转场 叠化 · 镜头原声音量 0.5',
  )
})
