import { expect, it } from 'vite-plus/test'
import { angleInstruction, describeMove, isStill, STILL } from './retake'

it('机位变化说清方向、角度和远近，没动的不写', () => {
  expect(isStill(STILL)).toBe(true)
  expect(describeMove({ turn: -45, tilt: 30, distance: 'near' })).toBe(
    '从原机位向画面左侧绕主体 45°，升高机位，向下俯拍约 30°，靠近主体，景别更紧',
  )
  expect(describeMove({ turn: 180, tilt: -15, distance: 'same' })).toBe(
    '绕到主体正后方拍摄，降低机位，向上仰拍约 15°',
  )
  expect(angleInstruction({ turn: 45, tilt: 0, distance: 'same' })).toContain(
    '向画面右侧绕主体 45°。只改变摄影机的位置',
  )
})
