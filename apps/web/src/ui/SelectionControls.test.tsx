// @vitest-environment happy-dom
import { useState } from 'react'
import { expect, it, vi } from 'vite-plus/test'
import { act, renderApp, screen } from '../testing/render'
import { Segmented } from './Segmented'
import { Select } from './Select'

const options = [
  { value: '', label: '默认' },
  { value: 'blocked', label: '暂不可用', disabled: true },
  { value: 'hd', label: '高清' },
]

it('分段支持空值，方向键跳过禁用项，确认不会取消唯一的选择', async () => {
  const changed = vi.fn()
  function Form() {
    const [value, setValue] = useState('')
    return (
      <Segmented
        label="画质"
        options={options}
        value={value}
        onChange={(v) => {
          changed(v)
          setValue(v)
        }}
      />
    )
  }
  const { user } = renderApp(<Form />)
  const first = screen.getByRole('button', { name: '默认' })
  const hd = screen.getByRole('button', { name: '高清' })
  expect(first.getAttribute('aria-pressed')).toBe('true')
  act(() => first.focus())
  await user.keyboard('{ArrowRight}')
  expect(document.activeElement).toBe(hd)
  expect(changed).not.toHaveBeenCalled()
  await user.keyboard('{Enter}{Enter}')
  expect(hd.getAttribute('aria-pressed')).toBe('true')
  expect(changed.mock.calls).toEqual([['hd']])
  await user.keyboard('{ArrowLeft} ')
  expect(changed.mock.calls).toEqual([['hd'], ['']])
})

it('下拉列表打开后能直接键盘跳选、跳过禁用项，空列表不可操作', async () => {
  const changed = vi.fn()
  const { user, rerender } = renderApp(
    <Select aria-label="画质" options={options} value="" onChange={changed} />,
  )
  const trigger = screen.getByRole('combobox', { name: '画质' })
  await user.click(trigger)
  await user.keyboard('{ArrowDown}{Enter}')
  expect(changed.mock.calls).toEqual([['hd']])
  rerender(<Select aria-label="画质" options={[]} value="已删除的画质" onChange={changed} />)
  expect(trigger.textContent).toContain('已删除的画质')
  expect(trigger).toHaveProperty('disabled', true)
})
