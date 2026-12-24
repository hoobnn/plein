import { shotPresets } from '@plein/nodes'

/** 对着已有画面换机位、换光：拼成完整的改图指令，其余内容要求保持不变。 */

export interface CameraMove {
  /** 水平绕主体的角度，正数往画面右侧绕 */
  turn: number
  /** 俯仰，正数是从高处往下拍 */
  tilt: number
  distance: 'near' | 'same' | 'far'
}
export const STILL: CameraMove = { turn: 0, tilt: 0, distance: 'same' }
export const isStill = (move: CameraMove) => !move.turn && !move.tilt && move.distance === 'same'

export function describeMove({ turn, tilt, distance }: CameraMove): string {
  const side = turn > 0 ? '右' : '左'
  return [
    Math.abs(turn) === 180
      ? '绕到主体正后方拍摄'
      : turn && `从原机位向画面${side}侧绕主体 ${Math.abs(turn)}°`,
    tilt > 0 && `升高机位，向下俯拍约 ${tilt}°`,
    tilt < 0 && `降低机位，向上仰拍约 ${-tilt}°`,
    distance === 'near' && '靠近主体，景别更紧',
    distance === 'far' && '拉远，露出更多环境',
  ]
    .filter(Boolean)
    .join('，')
}

export const angleInstruction = (move: CameraMove) =>
  `参考图是一个定格的瞬间，换一个机位重拍同一瞬间：${describeMove(move)}。只改变摄影机的位置；人物长相、服装、姿势、场景陈设、光线和画风都与参考图一致，被遮挡的部分按场景合理补全。`

export const LIGHTS = shotPresets.filter((preset) => preset.slot === 'camera.light')

export const lightInstruction = (light: string) =>
  `给参考图重新打光：${light}。只改变光线、阴影和随之变化的色调；构图、机位、人物长相、服装、姿势、场景陈设和画风都与参考图一致。`
