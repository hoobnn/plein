import { expect, it } from 'vite-plus/test'
import { CAMERA_PARTS, cameraLabel, composeCamera, parseCamera } from './cinematography'

it('每个选项都能从拼好的文字里认回来，自己写的内容不丢', () => {
  for (const part of CAMERA_PARTS)
    for (const option of part.options)
      expect(parseCamera(composeCamera({ [part.key]: option.id }))).toEqual({
        picks: { [part.key]: option.id },
        rest: '',
      })
  const text = composeCamera({ aperture: '1.4', body: 'film35', focal: '85' }, '轻微暗角')
  expect(parseCamera(text)).toEqual({
    picks: { body: 'film35', focal: '85', aperture: '1.4' },
    rest: '轻微暗角',
  })
  expect(cameraLabel(text)).toBe('35mm 胶片 · 85mm · f/1.4 · 轻微暗角')
  expect(composeCamera({})).toBe('')
})

it('短焦距自定义值不会截断机身说明、其他焦距或自写的长句', () => {
  const parts = CAMERA_PARTS.map((part) =>
    part.key === 'focal'
      ? {
          ...part,
          options: [{ id: 'personal/35', label: '自定 35', value: '35mm' }, ...part.options],
        }
      : part,
  )
  const picks = { body: 'film35', focal: 'personal/35' }
  expect(parseCamera(composeCamera(picks, '模拟 135mm 长焦风格', parts), parts)).toEqual({
    picks,
    rest: '模拟 135mm 长焦风格',
  })
  expect(parseCamera('135mm，35mm 胶片效果', parts)).toEqual({
    picks: {},
    rest: '135mm，35mm 胶片效果',
  })
})
