// @vitest-environment happy-dom
import { linkExistingShots } from '@plein/capabilities'
import { connect, createElement, scriptDocument, sequenceInstancesOf, setParams } from '@plein/doc'
import {
  builtinPreset,
  CAMERA_PARTS,
  composeCamera,
  corePlugin,
  parseCamera,
  presetChoice,
  Shot,
} from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import type { Catalog, StoryboardBatchPlan } from '@plein/protocol'
import { expect, it, vi } from 'vite-plus/test'
import { api } from '../../api/client'
import { nodeElement } from '../../canvas/nodes'
import { useCatalog } from '../../stores/catalog'
import { fireEvent, renderApp, screen, within } from '../../testing/render'
import * as dialogs from '../../ui/Dialog'
import { bundleFor } from '../presets/BundlePicker'
import { storyboardFixture } from '../storyboard/testing'
import { applyBoardBundle, ensureExpanded, generateShots } from './actions'
import { applyFilmDesign, syncFilm } from './film'
import { GenerateSettings } from './GenerateSettings'
import { studioBoards } from './model'
import { FILM_SETTINGS, inheritedSettings } from './settings'
import { BatchPanel } from './ShotPanel'
import { removeShots, setShotParams } from './shots'
import { withGenerationSettings } from './StudioPresets'

const catalog: Catalog = {
  plugins: [],
  templates: [],
  prompts: [],
  defaultModels: {},
  nodes: corePlugin.nodes.map((n) => ({ ...describeNode(n, 'plein/core'), executable: true })),
  providers: [
    {
      id: 'test/art',
      title: '生成平台',
      plugin: 'test/plugin',
      enabled: true,
      configured: true,
      credentialCount: 1,
      settingsSchema: {},
      secrets: [],
      models: [
        {
          id: 'image',
          title: '图片',
          capabilities: ['image.generate'],
          limits: { resolutions: ['2K', '4K'] },
        },
        {
          id: 'video',
          title: '视频',
          capabilities: ['video.generate'],
          limits: { resolutions: ['720p', '1080p'] },
        },
        {
          id: 'other',
          title: '第二个视频模型',
          capabilities: ['video.generate'],
          limits: { resolutions: ['1080p'] },
        },
      ],
    },
  ],
}
const node = (type: string) => nodeElement(catalog.nodes.find((n) => n.type === type)!)
const bundle = bundleFor(
  'studio',
  {
    id: 'personal/p-art',
    kind: 'bundle',
    title: '创作组合',
    template: '',
    bundle: {
      picks: {},
      video: { model: 'test/art:other', resolution: '1080p', audio: false, count: 2 },
    },
  },
  [],
)

function setup() {
  const f = storyboardFixture()
  useCatalog.setState({ catalog })
  const shots = (board = f.board) =>
    studioBoards(f.engine, catalog).find((b) => b.id === board)!.shots
  const addBoard = () =>
    createElement(f.doc, {
      ...node('plein/storyboard'),
      x: 500,
      y: 0,
      params: { shots: [Shot.parse({ id: 's', no: 1, duration: 3 })] },
    })
  return { ...f, shots, addBoard }
}

it.each(['image', 'video'] as const)(
  '批量套用 %s 设置只跨阶段同步画幅，保留另一阶段的模型和参数',
  (stage) => {
    const f = setup()
    ensureExpanded(f.engine, f.board)
    for (const [i, shot] of f.shots().entries()) {
      const aspectRatio = i ? '16:9' : '9:16'
      setParams(f.doc, shot.image!.id, {
        aspectRatio,
        model: 'test/art:image',
        resolution: i ? '4K' : '2K',
        options: { 'test/art:image': { quality: i ? 'high' : 'low' } },
      })
      setParams(f.doc, shot.video!.id, {
        aspectRatio,
        model: 'test/art:video',
        resolution: i ? '1080p' : '720p',
        audio: !!i,
        options: { 'test/art:video': { seed: i } },
      })
    }
    f.flush()
    const all = f.shots()
    const other = stage === 'image' ? 'video' : 'image'
    renderApp(<GenerateSettings engine={f.engine} stage={stage} shots={[all[0]!]} all={all} />)
    fireEvent.click(screen.getByRole('button', { name: '应用到全部 2 个镜头' }))
    const after = f.shots()
    expect(after[1]![stage]!.params).toMatchObject({
      aspectRatio: '9:16',
      resolution: all[0]![stage]!.params!.resolution,
    })
    for (const [i, shot] of after.entries())
      expect(shot[other]!.params).toEqual({ ...all[i]![other]!.params, aspectRatio: '9:16' })
  },
)

it('跨阶段换画幅时不因视频模型暂时不可用而清掉其分辨率', () => {
  const f = setup()
  ensureExpanded(f.engine, f.board)
  const all = f.shots()
  setParams(f.doc, all[0]!.video!.id, { model: 'disabled/art:video', resolution: '1080p' })
  setShotParams(f.engine, all, 'image', {
    aspectRatio: '9:16',
    model: 'test/art:image',
    resolution: '2K',
  })
  expect(f.shots()[0]!.video!.params).toMatchObject({
    aspectRatio: '9:16',
    model: 'disabled/art:video',
    resolution: '1080p',
  })
})

it.each([false, true])(
  '多选只改光圈时逐镜保留镜头图和原文字（摄影机文字不同 %s）',
  async (different) => {
    const f = setup()
    const shots = f.read().map((s, i) => ({
      ...s,
      camera: composeCamera(
        { body: 'digital', lens: 'clean', focal: different && i ? '35' : '14' },
        different && i ? '柔光' : '轻微暗角',
      ),
      directionImages: { lens: [(i ? 'b' : 'a').repeat(64)], palette: ['c'.repeat(64)] },
    }))
    f.write(shots)
    f.flush()
    renderApp(
      <BatchPanel
        engine={f.engine}
        stage="image"
        shots={f.shots()}
        total={shots.length}
        onClose={() => {}}
      />,
    )
    const button = screen.getByRole('button', { name: /^摄影机：/ })
    vi.spyOn(button, 'getClientRects').mockReturnValue([
      new DOMRect(0, 0, 120, 40),
    ] as unknown as DOMRectList)
    fireEvent.click(button)
    const aperture = await screen.findByRole('radiogroup', { name: '光圈' })
    expect(screen.getByRole('radiogroup', { name: '镜头' }).textContent).toContain('多个值')
    fireEvent.click(within(aperture).getByRole('radio', { name: 'f/1.4' }))
    for (const [i, shot] of f.read().entries()) {
      const previous = shots[i]!
      const { picks, rest } = parseCamera(previous.camera)
      expect(shot.camera).toBe(composeCamera({ ...picks, aperture: '1.4' }, rest))
      expect(shot.directionImages).toEqual(previous.directionImages)
    }
  },
)

it('首次展开时采用本剧本的组合，后续同表设置优先，数量始终按剧本', () => {
  const f = setup()
  ensureExpanded(f.engine, f.board)
  const other = f.shots()[0]!.video!.id
  for (const shot of f.shots())
    setParams(f.doc, shot.video!.id, { model: 'test/art:video', audio: true, count: 4 })
  const b = f.addBoard()
  const script = createElement(f.doc, { ...scriptDocument(), x: 0, y: 0 })
  setParams(f.doc, script, { [FILM_SETTINGS]: withGenerationSettings({}, bundle) })
  connect(f.doc, [script, 'text'], [b, 'script'])
  f.flush()
  ensureExpanded(f.engine, b)
  const local = f.shots(b)[0]!.video!
  expect(local.params).toMatchObject(bundle.video!)
  setParams(f.doc, local.id, { model: 'test/art:video', audio: true, count: 3 })
  setParams(f.doc, other, { model: 'test/art:other', audio: false })
  // 再展开第三份分镜，不应抢占第二份分镜自己的设置。
  const last = f.addBoard()
  ensureExpanded(f.engine, last)
  setParams(f.doc, f.shots(last)[0]!.video!.id, { model: 'test/art:other', audio: false, count: 4 })
  expect(inheritedSettings(f.engine, 'video', new Set(), b)).toMatchObject({
    model: 'test/art:video',
    audio: true,
    count: 2,
  })
})

it('只设置原声和数量时保留全片模型，不复制其他镜头的数量', () => {
  const f = setup()
  ensureExpanded(f.engine, f.board)
  for (const shot of f.shots())
    setParams(f.doc, shot.video!.id, {
      model: 'test/art:video',
      resolution: '720p',
      audio: true,
      count: 4,
    })
  const b = f.addBoard()
  const script = createElement(f.doc, { ...scriptDocument(), x: 0, y: 0 })
  setParams(f.doc, script, { [FILM_SETTINGS]: { video: { audio: false, count: 2 } } })
  connect(f.doc, [script, 'text'], [b, 'script'])
  f.flush()
  expect(inheritedSettings(f.engine, 'video', new Set(), b)).toMatchObject({
    model: 'test/art:video',
    resolution: '720p',
    audio: false,
    count: 2,
  })
})

it('套用组合只写当前未脱离镜头，撤销后独立节点仍保留', () => {
  const f = setup()
  ensureExpanded(f.engine, f.board)
  const [removed, active] = f.shots()
  const video = active!.video!
  const copy = createElement(f.doc, {
    ...node('plein/video'),
    x: 0,
    y: 500,
    params: {
      source: { storyboard: f.board, shot: active!.shot.id, role: 'video', detached: true },
      count: 3,
    },
  })
  removeShots(f.engine, [removed!])
  const read = () => [removed!.video!.id, copy].map((id) => f.doc.get(id)!.params)
  const independent = read()
  f.doc.undo.stopCapturing()
  f.doc.ydoc.transact(() => applyBoardBundle(f.engine, f.board, bundle, CAMERA_PARTS), f.doc.origin)
  f.flush()
  expect(f.doc.get(video.id)!.params).toMatchObject(bundle.video!)
  expect(read()).toEqual(independent)
  f.engine.undo()
  expect(f.doc.get(video.id)!.params).toEqual(video.params)
  expect(read()).toEqual(independent)
})

it.each([true, false])('新片段继承全片节奏，重复同步保留手调（展开前存在序列 %s）', (before) => {
  const f = setup()
  if (!before) ensureExpanded(f.engine, f.board)
  const sequence = createElement(f.doc, { ...node('plein/sequence'), x: 600, y: 0 })
  applyFilmDesign(f.engine, { pacing: presetChoice(builtinPreset('plein/pacing-rapid')!) })
  if (before) ensureExpanded(f.engine, f.board)
  const boards = studioBoards(f.engine, catalog)
  for (const s of boards[0]!.shots) s.videoId = 'video-' + s.shot.id
  const clips = () => sequenceInstancesOf(f.doc.get(sequence)!)
  syncFilm(f.engine, boards)
  expect(clips()).toMatchObject([
    { speed: 1.25, lineGap: 0.06 },
    { speed: 1.25, lineGap: 0.06 },
  ])
  const adjusted = clips().map((c) => ({ ...c, speed: 0.8, lineGap: 0.42 }))
  setParams(f.doc, sequence, { clips: adjusted })
  linkExistingShots(
    f.doc,
    f.board,
    f.read().map((s) => s.id),
  )
  syncFilm(f.engine, boards)
  expect(clips()).toEqual(adjusted)
})

it('旧序列展开只给新建片段套用节奏', () => {
  const f = setup()
  const sequence = createElement(f.doc, {
    ...node('plein/sequence'),
    nodeVersion: 1,
    x: 0,
    y: 0,
    params: {
      studioPacing: { shotSeconds: 3, speed: 1.25, lineGap: 0.06 },
      clips: [{ source: 'other', in: 2, speed: 0.75, lineGap: 0.4 }],
    },
  })
  ensureExpanded(f.engine, f.board)
  expect(f.doc.get(sequence)!.params!.clips).toMatchObject([
    { source: 'other', in: 2, speed: 0.75, lineGap: 0.4 },
    { speed: 1.25, lineGap: 0.06 },
    { speed: 1.25, lineGap: 0.06 },
  ])
})

it.each([
  { amount: 4, currency: 'CNY', unknown: 0, total: '约 ¥8.00' },
  { amount: 2, currency: 'CNY', unknown: 0, total: '约 ¥6.00' },
  { amount: 2, currency: 'USD', unknown: 0, total: '约 ¥4.00，约 2.00 USD' },
  { amount: 0, currency: 'CNY', unknown: 4, total: '约 ¥4.00，另有 4 次暂无价格信息' },
])(
  '跨表生成视频确认按币种合计，区分候选和调用次数 $total',
  async ({ amount, currency, unknown, total }) => {
    const f = setup()
    const second = f.addBoard()
    const requests = [f.board, second].map((boardId) => {
      ensureExpanded(f.engine, boardId)
      const shot = f.shots(boardId)[0]!
      setParams(f.doc, shot.video!.id, { count: 4, duration: 3 })
      return { boardId, shotIds: [shot.shot.id] }
    })
    vi.spyOn(api, 'storyboardBatchPreview').mockImplementation(
      async (_canvas, boardId, request): Promise<StoryboardBatchPlan> => {
        const first = boardId === f.board
        return {
          sourceId: boardId,
          expiresAt: 1,
          token: boardId,
          request,
          rows: [
            {
              key: 'one',
              name: '镜头',
              nodeId: f.shots(boardId)[0]!.video!.id,
              action: 'run',
              reason: '',
              calls: 4,
              prerequisite: false,
            },
          ],
          summary: {
            run: 1,
            reuse: 0,
            blocked: 0,
            skip: 0,
            calls: 4,
            prices: first
              ? [{ currency: 'CNY', amount: 4 }]
              : unknown
                ? []
                : [{ currency, amount }],
            unknownCalls: first ? 0 : unknown,
          },
        }
      },
    )
    const confirm = vi.spyOn(dialogs, 'confirmDialog').mockResolvedValue(false)
    const commit = vi.spyOn(api, 'storyboardBatchCommit')
    expect(await generateShots(f.engine, 'video', requests)).toBe(false)
    const options = confirm.mock.calls[0]![0]
    expect(options.title).toBe('生成 8 段视频')
    expect(options.message).toContain('2 个镜头共 6 秒，合计生成 24 秒')
    expect(options.message).toContain('共调用模型 8 次，' + total + '。')
    expect(commit).not.toHaveBeenCalled()
  },
)
