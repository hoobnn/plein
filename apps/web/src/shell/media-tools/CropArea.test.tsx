// @vitest-environment happy-dom
import { expect, it, vi } from 'vite-plus/test'
import { fireEvent, renderApp, screen } from '../../testing/render'
import { centeredCrop, CropArea } from './CropArea'

it('按画幅居中取最大范围，视频宽高取偶数', () => {
  expect(centeredCrop({ width: 1000, height: 1000 }, 16 / 9, 'image')).toEqual({
    left: 0,
    top: 218,
    width: 1000,
    height: 563,
  })
  expect(centeredCrop({ width: 1000, height: 1000 }, 16 / 9, 'video').height % 2).toBe(0)
})

it('空白处拖出新范围，在范围内拖动则移动且不越界', () => {
  const onChange = vi.fn()
  const size = { width: 1000, height: 500 }
  const props = { assetId: 'a', kind: 'image' as const, size, onChange }
  const view = renderApp(
    <CropArea {...props} rect={{ left: 0, top: 0, width: 1000, height: 500 }} />,
  )
  const setup = () => {
    const area = screen.getByTestId('crop-area')
    area.setPointerCapture = vi.fn()
    area.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100)
    return area
  }
  let area = setup()
  fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 20, clientY: 10 })
  fireEvent.pointerMove(area, { pointerId: 1, clientX: 120, clientY: 60 })
  fireEvent.pointerUp(area, { pointerId: 1 })
  expect(onChange).toHaveBeenLastCalledWith({ left: 100, top: 50, width: 500, height: 250 })

  view.rerender(<CropArea {...props} rect={{ left: 100, top: 50, width: 500, height: 250 }} />)
  area = setup()
  fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 60, clientY: 30 })
  fireEvent.pointerMove(area, { pointerId: 1, clientX: 200, clientY: 100 })
  expect(onChange).toHaveBeenLastCalledWith({ left: 500, top: 250, width: 500, height: 250 })
})
