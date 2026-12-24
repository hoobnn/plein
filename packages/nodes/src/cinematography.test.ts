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
