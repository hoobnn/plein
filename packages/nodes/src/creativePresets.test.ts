import { describe, expect, it } from 'vite-plus/test'
import {
  BUILTIN_PRESETS,
  builtinPreset,
  bundleDesign,
  PRESET_KINDS,
  PresetContent,
  creativePresets,
  personalizedPrompts,
} from './creativePresets'
import { corePrompts, presetsFor } from './prompts'
import { shotPresets } from './shotPresets'
import { CreativeDesign, designOf, presetChoice, visualText } from './creativeControls'
import { appliedPresetImages, removePresetImage } from './appliedImages'
import { designShot, diffPlan, planParams, Shot, syncPlan } from './storyboard'

const prompts = [...corePrompts, ...shotPresets].map((p) => ({ ...p, plugin: 'plein/core' }))

describe('创作预设目录', () => {
  it('所有内置项都可以打开编辑再保存，名称只在同类内唯一，画风在两个入口使用同一份文字', () => {
    const ids = new Set<string>()
    const names = new Set<string>()
    for (const { id, ...content } of BUILTIN_PRESETS) {
      expect(PresetContent.parse(content)).toEqual(content)
      ids.add(id)
      names.add(content.kind + '/' + content.title)
      if (content.kind === 'style')
        expect(prompts.find((p) => p.id === id)).toMatchObject({
          slot: 'style',
          title: content.title,
          template: content.template,
        })
    }
    expect(ids.size).toBe(BUILTIN_PRESETS.length)
    expect(names.size).toBe(ids.size)
    expect(new Set(BUILTIN_PRESETS.map((p) => p.kind))).toEqual(new Set(PRESET_KINDS))
    for (const item of BUILTIN_PRESETS.filter((p) => p.kind === 'bundle')) {
      const snapshot = bundleDesign(item, BUILTIN_PRESETS)
      expect(CreativeDesign.parse(snapshot)).toEqual(snapshot)
    }
  })

  it('拒绝组合套组合、空组合、跨类型参数和无效时间或倍速', () => {
    for (const extra of [
      { kind: 'bundle', bundle: { picks: { bundle: 'nested' } } },
      { kind: 'bundle', bundle: { picks: {}, video: {} } },
      { kind: 'bundle', bundle: { video: { count: 5 } } },
      { kind: 'transition', transition: { transition: '推移', transitionDuration: 0.1 } },
      { kind: 'speech', speech: { speed: 2.1 } },
      { kind: 'pacing', pacing: { shotSeconds: 0, speed: 1, lineGap: 1 } },
      { kind: 'weather', positive: '保留手部轮廓' },
      { kind: 'material', speech: { speed: 1 } },
    ])
      expect(PresetContent.safeParse({ title: '测试', template: '测试', ...extra }).success).toBe(
        false,
      )
  })

  it('组合解析当前账号的改写，镜头追加参数时保留其他镜头项，画面与声音各自取用', () => {
    const ref = 'a'.repeat(64)
    const design = bundleDesign(
      builtinPreset('plein/bundle-doc')!,
      creativePresets([
        { ...builtinPreset('plein/composition-thirds')!, template: '靠右三分线', images: [ref] },
      ]),
    )
    const action = presetChoice(builtinPreset('plein/action-turn')!)
    const base = Shot.parse({
      id: 's',
      no: 1,
      camera: '现代定焦镜头，轮廓干净锐利，色彩还原中性通透，手写镜头',
      dialogue: [{ character: '林夏', line: '回家了' }],
      creative: { action },
    })
    const shot = designShot(base, design)
    expect(shot.camera).toContain('手写镜头')
    expect(shot.camera).toContain('35mm 焦距')
    expect(shot.duration).toBe(7)
    const image = planParams(shot, 'image')
    const video = planParams(shot, 'video')
    const speech = planParams(shot, 'speech')
    expect(speech).toMatchObject({ text: '回家了', instruction: design.speech!.template, speed: 1 })
    expect(image.creative).not.toHaveProperty('speech')
    expect(visualText(designOf(image.creative), false)).toContain(action.still)
    expect(visualText(designOf(video.creative), true)).toContain(action.template)
    expect(visualText(designOf(image.creative), false)).toContain('靠右三分线')
    expect(appliedPresetImages(image, 'image.generate')).toMatchObject([
      { assetId: ref, use: 'composition' },
    ])
    const cleared = { ...image, ...removePresetImage(image, ref) }
    expect(appliedPresetImages(cleared, 'image.generate')).toEqual([])
    expect(shot.creative?.composition?.images).toEqual([ref])
  })

  it('移除画风图后只保护画风，其他类别仍可替换和撤掉，保留图片顺序', () => {
    const a = 'a'.repeat(64),
      b = 'b'.repeat(64),
      c = 'c'.repeat(64),
      d = 'd'.repeat(64)
    const shot = Shot.parse({
      id: 's',
      no: 1,
      lighting: '侧光',
      directionImages: { lighting: [b], lens: [d, c] },
    })
    const before = planParams(shot, 'image', { styleImages: [a] })
    const actual = { ...before, ...removePresetImage(before, a) }
    const updated = designShot(shot, {
      'camera.light': { ...presetChoice(builtinPreset('plein/light-golden')!), images: [c] },
    })
    const wanted = planParams(updated, 'image', { styleImages: [a] })
    const ctx = {
      plan: { version: 'old', params: before, accepted: before, keep: [] },
      version: 'new',
      actual,
      wanted,
    }
    const first = syncPlan('image', 'unmodified', ctx)
    expect(first.plan.keep).toEqual(['planImages.style'])
    expect(first.params.planImages).toEqual({ lighting: [c], lens: [d, c] })
    const merged = { ...actual, ...first.params }
    expect(appliedPresetImages(merged, 'image.generate').map((image) => image.assetId)).toEqual([
      c,
      d,
    ])
    const next = {
      plan: first.plan,
      actual: merged,
      version: 'clear',
      wanted: { ...wanted, planImages: { style: [b] } },
    }
    expect(
      diffPlan('image', next)
        .filter((d) => d.overridden)
        .map((d) => d.key),
    ).toEqual(['planImages.style'])
    const cleared = syncPlan('image', 'unmodified', next)
    expect(cleared.params).toHaveProperty('planImages', undefined)
    expect(cleared.plan.params).not.toHaveProperty('planImages')
    expect(syncPlan('image', 'keep-overrides', next).params).toEqual({})
    expect(before.planImages).toEqual({ style: [a], lighting: [b], lens: [d, c] })
  })

  it('旧计划中已接管整组图片的标记继续保护原有选择', () => {
    const before = { planImages: { lighting: ['a'.repeat(64)] } }
    const ctx = {
      plan: { version: 'old', params: before, accepted: before, keep: ['planImages'] },
      actual: before,
      version: 'new',
      wanted: { planImages: { style: ['b'.repeat(64)] } },
    }
    const update = syncPlan('image', 'unmodified', ctx)
    expect(update.params).toEqual({})
    expect(update.plan.keep).toEqual(['planImages'])
    expect(update.plan.params.planImages).toEqual(before.planImages)
    expect(diffPlan('image', ctx).filter((d) => d.overridden)).toMatchObject([
      { key: 'planImages' },
    ])
  })

  it('单独移除节点的构图参考图后仍可同步分镜的天气与服装，保护范围只限该构图', () => {
    const pick = (id: string) => presetChoice(builtinPreset('plein/' + id)!)
    const composition = pick('composition-thirds')
    const original = { ...composition, images: ['a'.repeat(64)] }
    const weather = pick('weather-drizzle'),
      wardrobe = pick('wardrobe-jacket')
    const actual = { creative: { composition } }
    const ctx = {
      plan: { version: 'old', params: { creative: { composition: original } }, keep: [] },
      version: 'rain',
      actual,
      wanted: { creative: { composition: original, weather } },
    }
    const first = syncPlan('image', 'unmodified', ctx)
    expect(first.params).toEqual({ creative: { composition, weather } })
    const next = {
      plan: first.plan,
      version: 'clear',
      actual: { ...actual, ...first.params },
      wanted: { creative: { wardrobe } },
    }
    expect(diffPlan('image', next).filter((d) => d.overridden)).toHaveLength(1)
    expect(syncPlan('image', 'unmodified', next).params).toEqual({
      creative: { composition, wardrobe },
    })
    expect(syncPlan('image', 'keep-overrides', next).params).toEqual({})
  })

  it('旧镜头首次套用语速时默认 1 不是手改，取消预设恢复默认，保护手改值', () => {
    const base = Shot.parse({
      no: 1,
      id: 's',
      emotion: '平静',
      dialogue: [{ character: '甲', line: '出发' }],
    })
    const orig = planParams(base, 'speech')
    const wanted = planParams(
      designShot(base, { speech: presetChoice(builtinPreset('plein/speech-warm')!) }),
      'speech',
    )
    const plan = { params: orig, version: 'old', keep: [] }
    const sync = (speed: number) =>
      syncPlan('speech', 'unmodified', { plan, version: 'new', wanted, actual: { ...orig, speed } })
    const result = sync(1)
    expect(result.params).toMatchObject({ speed: 0.92, instruction: wanted.instruction })
    expect(sync(1.2).params).not.toHaveProperty('speed')
    const clear = syncPlan('speech', 'unmodified', {
      plan: result.plan,
      version: 'clear',
      wanted: orig,
      actual: wanted,
    })
    expect(clear.params).toMatchObject({ speed: 1, instruction: '平静' })
  })

  it('自建和改写按节点过滤，插件内容不变，配方可清掉默认参数', () => {
    const plugin = { ...prompts[0]!, id: 'example/source', plugin: 'example/plugin' }
    const shared = [...prompts, plugin]
    const edits = [
      { id: 'plein/three-view', kind: 'image', title: '双视图', template: '正面和背面' },
      { id: 'personal/move', kind: 'camera.move', title: '绕过', template: '绕过前景' },
      { id: 'personal/audio', kind: 'music', title: '静谧', template: '舒缓留白' },
      { id: 'personal/palette', kind: 'palette', title: '竹青', template: '青绿与米白' },
    ] as const
    const result = personalizedPrompts(shared, edits)
    expect(presetsFor(result, { type: 'plein/music', capability: 'audio.music' })[0]?.id).toBe(
      'personal/audio',
    )
    expect(result.find((p) => p.id === 'personal/move')).toMatchObject({
      slot: 'camera.move',
      appliesTo: ['video.generate'],
    })
    expect(result.find((p) => p.id === 'personal/palette')).toBeUndefined()
    expect(result.find((p) => p.id === 'plein/three-view')?.params).toBeUndefined()
    expect(prompts.find((p) => p.id === 'plein/three-view')?.params).toMatchObject({ count: 1 })
    expect(result.find((p) => p.id === plugin.id)).toEqual(plugin)
    expect(creativePresets(edits).filter((p) => p.id === 'plein/three-view')).toEqual([edits[0]])
  })
})
