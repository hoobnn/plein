import { describe, expect, it } from 'vite-plus/test'
import {
  applyShotLines,
  composeShotLines,
  pickShotPresets,
  presetsFor,
  shotConflicts,
  shotLinesIntact,
  shotPresets,
  shotStateOf,
} from './index'

const video = 'video.generate'
// 固定短文案验证组合规则，内置提示词可以独立优化。
const samples: Record<string, string> = {
  'plein/cam-push': '推近主体',
  'plein/cam-static': '固定机位，镜头不动',
  'plein/cam-orbit': '环绕主体',
  'plein/shot-medium': '中景，膝盖以上',
  'plein/shot-full': '全景，人物全身入画',
  'plein/light-back': '逆光，轮廓光',
  'plein/style-film': '胶片质感，细腻颗粒，暖色调',
  'plein/style-noir': '黑色电影，高反差黑白，硬光阴影',
}
const fixtures = shotPresets.map((p) => ({ ...p, template: samples[p.id] ?? p.template }))
const pick = (
  prompt: string,
  change: Parameters<typeof pickShotPresets>[0]['change'],
  state = shotStateOf(undefined),
) => pickShotPresets({ prompt, state, change, presets: fixtures, capability: video })

describe('镜头与风格预设', () => {
  it('拼成镜头一行、风格一行；速度只加在会动的运镜上', () => {
    const lines = composeShotLines(
      {
        picks: {
          'camera.move': 'plein/cam-push',
          'camera.shot': 'plein/shot-medium',
          'camera.light': 'plein/light-back',
          style: 'plein/style-film',
        },
        speed: 'slow',
      },
      fixtures,
      video,
    )
    expect(lines).toEqual({
      camera: '镜头：缓慢推近主体，中景，膝盖以上，逆光，轮廓光。',
      style: '风格：胶片质感，细腻颗粒，暖色调。',
    })
    const still = composeShotLines(
      { picks: { 'camera.move': 'plein/cam-static' }, speed: 'fast' },
      fixtures,
      video,
    )
    expect(still.camera).toBe('镜头：固定机位，镜头不动。')
    // 图片没有运镜，开头写「画面」
    expect(
      composeShotLines(
        { picks: { 'camera.move': 'plein/cam-push', 'camera.shot': 'plein/shot-full' } },
        fixtures,
        'image.generate',
      ),
    ).toEqual({ camera: '画面：全景，人物全身入画。' })
  })

  it('换选项只替换自己那行，清空时连换行一起删；用户写的内容不动', () => {
    const a = pick('女孩站在雨里', { picks: { 'camera.move': 'plein/cam-push' } })
    expect(a.prompt).toBe('女孩站在雨里\n镜头：推近主体。')
    const b = pick(
      a.prompt,
      { picks: { 'camera.move': 'plein/cam-orbit' }, speed: 'slow' },
      a.state,
    )
    expect(b.prompt).toBe('女孩站在雨里\n镜头：缓慢环绕主体。')
    const c = pick(b.prompt, { picks: { style: 'plein/style-noir' } }, b.state)
    expect(c.prompt).toBe(
      '女孩站在雨里\n镜头：缓慢环绕主体。\n风格：黑色电影，高反差黑白，硬光阴影。',
    )
    const d = pick(c.prompt, { picks: { 'camera.move': null } }, c.state)
    expect(d.prompt).toBe('女孩站在雨里\n风格：黑色电影，高反差黑白，硬光阴影。')
  })

  it('那一行被手改过就不再替换，新行接到末尾', () => {
    const a = pick('海边', { picks: { 'camera.shot': 'plein/shot-long' } })
    const edited = a.prompt.replace('远景', '远景，海鸥飞过')
    expect(shotLinesIntact(edited, a.state.lines).camera).toBe(false)
    const b = pick(edited, { picks: { 'camera.shot': 'plein/shot-full' } }, a.state)
    expect(b.prompt).toBe(`${edited}\n镜头：全景，人物全身入画。`)
    expect(applyShotLines('x', {}, {})).toBe('x')
  })

  it('切换光影保留已删除的运镜和已更新的角度，手改的画风只在再次选择时追加', () => {
    const items = [
      { id: 'personal/move', slot: 'camera.move', template: '绕过石柱', title: '绕柱' },
      { id: 'personal/angle', slot: 'camera.angle', template: '贴地仰拍', title: '仰拍' },
      { id: 'personal/look', slot: 'style', template: '蓝晒纸', title: '蓝晒' },
    ] as const
    const first = pickShotPresets({
      prompt: '海岸',
      state: shotStateOf(null),
      presets: items,
      capability: video,
      change: {
        picks: {
          'camera.move': 'personal/move',
          'camera.angle': 'personal/angle',
          style: 'personal/look',
        },
      },
    })
    const presets = [
      ...fixtures,
      { ...items[1], template: '水面仰拍 $&' },
      { ...items[2], template: '靛蓝晒印' },
    ]
    const next = pickShotPresets({
      prompt: first.prompt.replace('蓝晒纸', '留白'),
      state: shotStateOf(JSON.parse(JSON.stringify(first.state))),
      presets,
      capability: video,
      change: { picks: { 'camera.light': 'plein/light-back' } },
    })
    expect(next.prompt).toBe('海岸\n镜头：绕过石柱，贴地仰拍，逆光，轮廓光。\n风格：留白。')
    const refreshed = pickShotPresets({
      ...next,
      presets,
      capability: video,
      change: { picks: { 'camera.angle': 'personal/angle', style: 'personal/look' } },
    })
    expect(refreshed.prompt).toBe(
      '海岸\n镜头：绕过石柱，水面仰拍 $&，逆光，轮廓光。\n风格：留白。\n风格：靛蓝晒印。',
    )
  })

  it('没有单项快照的旧画布切换画风时不会改写整行镜头', () => {
    const camera = '镜头：老版推近。'
    const state = shotStateOf({ picks: { 'camera.move': 'plein/cam-push' }, lines: { camera } })
    const next = pick(camera, { picks: { style: 'plein/style-film' } }, state)
    expect(next.state.lines.camera).toBe(camera)
    expect(next.prompt.split('\n')[0]).toBe(camera)
  })

  it('旧风格行可以恢复为选用时的文字，个人运镜里已有速度或静止描述时不再叠加', () => {
    const state = shotStateOf({
      picks: { style: 'plein/style-film' },
      lines: { style: '风格：旧版颗粒。' },
    })
    expect(state.applied?.style?.template).toBe('旧版颗粒')
    for (const template of ['快速移过水面', '固定机位，水面静止']) {
      const lines = composeShotLines(
        { picks: { 'camera.move': 'personal/move' }, speed: 'slow' },
        [{ id: 'personal/move', slot: 'camera.move', template }],
        video,
      )
      expect(lines.camera).toBe('镜头：' + template + '。')
    }
  })

  it('明显冲突：固定机位却写了运镜、图片里写运镜、风格预设和 @风格卡同用', () => {
    const a = pick('镜头推近她的脸', { picks: { 'camera.move': 'plein/cam-static' } })
    expect(
      shotConflicts({ prompt: a.prompt, state: a.state, capability: video, styleCard: false }),
    ).toEqual(['提示词里另写了运镜，和「固定机位」冲突'])
    const b = pick('固定机位拍她', {
      picks: { 'camera.move': 'plein/cam-push', style: 'plein/style-hk' },
    })
    expect(
      shotConflicts({ prompt: b.prompt, state: b.state, capability: video, styleCard: true }),
    ).toHaveLength(2)
    expect(
      shotConflicts({
        prompt: '镜头环绕她',
        state: shotStateOf(undefined),
        capability: 'image.generate',
        styleCard: false,
      }),
    ).toEqual(['图片不会动，运镜描述最多被当成构图参考'])
    // 自己插进去的那行不算冲突
    const c = pick('她回头', { picks: { 'camera.move': 'plein/cam-orbit' } })
    expect(
      shotConflicts({ prompt: c.prompt, state: c.state, capability: video, styleCard: false }),
    ).toEqual([])
  })

  it('镜头条的选项不出现在行首 / 预设菜单里', () => {
    expect(presetsFor(shotPresets, { type: 'plein/video', capability: video })).toEqual([])
  })
})
