// @vitest-environment happy-dom
import {
  addFixedSequenceInstance,
  adoptResultManually,
  copySequenceParams,
  createElement,
  editSequenceInstance,
  fixSequenceInstance,
  manualDialogueClips,
  MAX_RESULTS,
  type NodeResult,
  removeSequenceInstance,
  reorderSequenceInstances,
  replaceSequenceSegment,
  sequenceInstancesOf,
  setParams,
  setResults,
  splitSequenceInstance,
  studioCutSources,
} from '@plein/doc'
import { createSubtitleTrack, sequenceNode, subtitleTrackStale } from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import type { Asset } from '@plein/protocol'
import { expect, it, vi } from 'vite-plus/test'
import { api } from '../../api/client'
import { fireEvent, renderApp } from '../../testing/render'
import * as dialog from '../../ui/Dialog'
import { readSequence } from '../sequence/sequenceRead'
import { expandShots } from '../storyboard/model'
import { storyboardFixture } from '../storyboard/testing'
import { exportFilm, filmClips, filmScope, missingVoices, syncFilm } from './film'
import { FilmView } from './FilmView'
import { studioBoards } from './model'
import { ShotPanel } from './ShotPanel'
import { addShotTake, moveShots, uploadShotMedia } from './shots'

const A = 'a'.repeat(64),
  B = 'b'.repeat(64),
  old = 'c'.repeat(64)
const asset = (id: string): Asset => ({
  id,
  kind: 'video',
  mime: 'video/mp4',
  size: 1,
  name: id,
  duration: 3,
  variants: [],
  createdAt: 1,
})
const video = (id: string): NodeResult => ({
  id,
  runId: id,
  at: 2,
  port: 'video',
  value: { type: 'video', assetId: id },
})
const pair: NodeResult[] = [
  { ...video(old), at: 1, outputGroup: 'old' },
  {
    id: 'tail',
    runId: old,
    at: 1,
    port: 'lastFrame',
    outputGroup: 'old',
    value: { type: 'image', assetId: 'tail-image' },
  },
]

function setup(lines = ['第一句']) {
  const f = storyboardFixture()
  f.write(
    f.read().map((shot, index) => ({
      ...shot,
      dialogue: (index ? ['另一个镜头'] : lines).map((line, i) => ({
        id: 'line-' + i,
        character: '旁白',
        line,
      })),
    })),
  )
  const expand = () =>
    expandShots(
      f.engine,
      f.board,
      f.read().map((shot) => shot.id),
      f.catalog,
      { mode: 'update' },
    )
  expand()
  const def = describeNode(sequenceNode, 'plein/core')
  const id = createElement(f.doc, {
    kind: 'node',
    name: '剪辑',
    nodeType: sequenceNode.type,
    nodeVersion: sequenceNode.version,
    ports: { inputs: def.inputs, outputs: def.outputs },
    params: { instanceVersion: 2, clips: [] },
    x: 100,
    y: 100,
    w: 320,
    h: 180,
  })
  const boards = () => studioBoards(f.engine, f.catalog)
  const shots = () => boards()[0]!.shots
  for (const [i, shot] of shots().entries()) {
    setResults(f.doc, shot.video!.id, i ? [video(B)] : [video(A), ...pair])
    for (const voice of shot.voices)
      setResults(f.doc, voice.node!.id, [
        {
          id: voice.text,
          runId: voice.text,
          port: 'audio',
          at: 1,
          value: { type: 'audio', assetId: voice.text },
        },
      ])
  }
  const sync = () => syncFilm(f.engine, boards())
  sync()
  const rows = () => sequenceInstancesOf(f.doc.get(id)!)
  const preview = () => filmClips(f.engine, shots(), asset)
  const read = () => readSequence(f.engine, id).rows
  const first = rows()[0]!.clipInstanceId
  const second = rows()[1]!.clipInstanceId
  const fix = () =>
    fixSequenceInstance(f.doc, id, first, {
      canvasId: 'canvas',
      assetId: old,
      duration: 3,
      resultId: old,
      sound: 'native',
    })
  return { ...f, id, boards, shots, expand, rows, sync, preview, read, first, second, fix }
}

it('采用旧尾帧只切换同组视频，反复同步后精剪身份、入出点与速度不变', () => {
  const f = setup()
  const source = f.shots()[0]!.video!.id
  expect(editSequenceInstance(f.doc, f.id, f.first, { in: 1, out: 2, speed: 1.5 })).toBe(true)
  const original = f.rows()
  for (const result of ['tail', old]) {
    adoptResultManually(f.doc, source, result)
    expect(f.shots()[0]!.videoId).toBe(old)
    f.sync()
    expect(f.rows()).toEqual(original)
    expect(f.preview()[0]).toMatchObject({ from: 1, speed: 1.5, shot: { videoId: old } })
  }
})

it('只读预览旧序列的顺序和修剪，不改写文档', () => {
  const f = setup()
  const clips = f
    .rows()
    .reverse()
    .map((row) => ({ source: row.source, in: 1, out: 2, speed: 2 }))
  setParams(f.doc, f.id, { instanceVersion: undefined, clips })
  expect(f.preview().map((item) => [item.shot.videoId, item.from, item.length])).toEqual([
    [B, 1, 0.5],
    [A, 1, 0.5],
  ])
  expect(f.doc.get(f.id)!.params?.instanceVersion).toBeUndefined()
  expect(f.doc.get(f.id)!.params?.clips).toEqual(clips)
})

it('成片按视频流时长、转场和台词延后排时间，跨后半段继续同一句', () => {
  const f = setup()
  editSequenceInstance(f.doc, f.id, f.first, { sound: 'voice', lineDelay: 0.2 })
  const tail = splitSequenceInstance(f.doc, f.id, f.first, 0.8)
  editSequenceInstance(f.doc, f.id, f.second, { transition: '叠化', transitionDuration: 0.2 })
  const clips = filmClips(f.engine, f.shots(), (id) => ({
    ...asset(id),
    videoDuration: 2.5,
    duration: 3,
  }))
  expect(clips[1]).toMatchObject({
    clipInstanceId: tail,
    start: 0.8,
    length: 1.7,
    volume: 0,
    lines: [],
    cues: [],
  })
  expect(clips[2]!.start).toBeCloseTo(2.3)
  expect(clips[0]!.lines[0]!.duration).toBeCloseTo(2.1)
  expect(clips[0]!.cues[0]).toMatchObject({ start: 0.2, text: '第一句' })
  expect(clips[0]!.cues[0]!.end).toBeCloseTo(2.3)
})

it('播放头进入仅原声的后半段仍能从对应进度听到上一段对白和字幕', () => {
  const f = setup()
  editSequenceInstance(f.doc, f.id, f.first, { sound: 'mix' })
  splitSequenceInstance(f.doc, f.id, f.first, 0.8)
  vi.spyOn(api, 'assetMeta').mockImplementation(async (id) => asset(id))
  const voices: number[] = []
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    if (this.tagName === 'AUDIO') voices.push(this.currentTime)
  })
  const view = renderApp(<FilmView engine={f.engine} boards={f.boards()} />)
  fireEvent.click(view.getAllByRole('button', { name: /跳到第 1 镜/ })[1]!)
  fireEvent.click(view.getByRole('button', { name: '播放' }))
  expect(voices).toEqual([0.8])
  expect(view.container.querySelector('.studio-subtitle')?.textContent).toBe('第一句')
})

it('手选、静音或仅原声不回退分镜原文，手写字幕仍然有效', () => {
  const f = setup()
  const other = f.rows()[1]!.dialogue
  editSequenceInstance(f.doc, f.id, f.first, { dialogue: other })
  expect(f.preview()[0]!.cues.map((c) => c.text)).toEqual(['另一个镜头'])
  editSequenceInstance(f.doc, f.id, f.first, { dialogue: '' })
  expect(f.preview()[0]!.cues).toEqual([])
  editSequenceInstance(f.doc, f.id, f.first, { dialogue: undefined, sound: 'native' })
  expect(f.preview()[0]!.cues).toEqual([])
  editSequenceInstance(f.doc, f.id, f.first, { subtitle: '保留原声说明' })
  expect(f.preview()[0]!.cues.map((c) => c.text)).toEqual(['保留原声说明'])
})

it('独立固定片段留在序列原位置，不占用分镜或重复补生成', () => {
  const f = setup()
  f.fix()
  const added = addFixedSequenceInstance(f.doc, f.id, f.rows()[0]!.source, { sound: 'native' })!
  expect(reorderSequenceInstances(f.doc, f.id, [f.first, added, f.second])).toBe(true)
  f.sync()
  expect(f.preview().map((c) => c.clipInstanceId)).toEqual([f.first, added, f.second])
  expect(f.preview()[1]).toMatchObject({ shot: { boardId: '', videoId: old }, followsVoice: false })
})

it('调到片头的仅原声尾段不会重新分配配音或分镜字幕', () => {
  const f = setup()
  editSequenceInstance(f.doc, f.id, f.first, { sound: 'mix' })
  const tail = splitSequenceInstance(f.doc, f.id, f.first, 1)!
  reorderSequenceInstances(f.doc, f.id, [tail, f.first, f.second])
  f.expand()
  f.sync()
  expect(f.rows()[0]).toMatchObject({ clipInstanceId: tail, sound: 'native', dialogue: '' })
  expect(f.preview()[0]).toMatchObject({ voiceIds: [], cues: [] })
  expect(f.preview()[1]!.voiceIds).toEqual(['第一句'])
})

it('部分导出提交失败时恢复剪辑，保留原来的对白连线', async () => {
  const f = setup()
  const source = f.shots()[0]!.video!.id
  const before = f.rows()
  f.doc.ydoc.transact(() => f.doc.mutable(source)!.set('adopted', null), f.doc.origin)
  vi.spyOn(dialog, 'choiceDialog').mockResolvedValue(true)
  vi.spyOn(api, 'runNode').mockRejectedValue(new Error('取消导出'))
  await exportFilm(f.engine, f.boards())
  expect(f.rows()).toEqual(before)
  expect(f.read()[0]!.dialogue?.assetId).toBe('第一句')
  expect(f.doc.get(f.id)!.params?.studioPendingClips).toBeUndefined()
})

it('临时失去采用项与仅导出已有镜头不会破坏切片、手选对白、字幕轨与叠加锚点', async () => {
  const f = setup()
  const source = f.shots()[0]!.video!.id
  editSequenceInstance(f.doc, f.id, f.first, {
    in: 0.2,
    out: 2.8,
    speed: 1.25,
    dialogue: f.rows()[1]!.dialogue,
  })
  const tail = splitSequenceInstance(f.doc, f.id, f.first, 1.1)!
  const overlays = [{ id: 'overlay', source: 'asset', clipInstanceId: tail, duration: 1 }]
  const initial = readSequence(f.engine, f.id)
  const subtitleTrack = createSubtitleTrack(initial.params, initial.rows, {
    clips: [3, 3, 3],
    dialogue: [1, undefined, 1],
  })
  setParams(f.doc, f.id, { overlays, subtitleTrack })
  const before = f.rows()
  f.doc.ydoc.transact(() => f.doc.mutable(source)!.set('adopted', null), f.doc.origin)
  expect(f.shots()[0]!.videoId).toBeUndefined()
  f.sync()
  expect(f.rows()).toEqual(before)
  expect(f.preview().map((c) => c.clipInstanceId)).toEqual([f.first, tail, f.second])
  const confirm = vi.spyOn(dialog, 'choiceDialog').mockResolvedValue(true)
  const run = vi.spyOn(api, 'runNode').mockResolvedValue({ runId: 'partial' })
  await exportFilm(f.engine, f.boards())
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: '仅导出已有镜头' }))
  expect(run).toHaveBeenCalledOnce()
  const subset = readSequence(f.engine, f.id)
  expect(subset.rows.map((r) => r.clip.assetId)).toEqual([B])
  expect(subset.params.overlays).toEqual([])
  expect(subtitleTrackStale(subset.params, subset.rows)).toBe(false)
  adoptResultManually(f.doc, source, A)
  expect(f.preview().map((c) => c.clipInstanceId)).toEqual([f.first, tail, f.second])
  f.sync()
  expect(f.rows()).toEqual(before)
  expect(f.doc.get(f.id)!.params).toMatchObject({ overlays, subtitleTrack })
  expect(f.doc.get(f.id)!.params?.studioPendingClips).toBeUndefined()
})

it('固定旧版本、移除另一镜后，工作台预览、再次展开与同步都保留原剪辑', () => {
  const f = setup()
  expect(f.fix()).toBe(true)
  const check = (want: string[]) => {
    expect(f.read().map((row) => row.clip.assetId)).toEqual(want)
    expect(f.preview().map((clip) => clip.shot.videoId)).toEqual(want)
  }
  check([old, B])
  f.sync()
  check([old, B])
  expect(removeSequenceInstance(f.doc, f.id, f.second)).toBe(true)
  check([old])
  f.expand()
  f.sync()
  f.sync()
  check([old])
  expect(removeSequenceInstance(f.doc, f.id, f.first)).toBe(true)
  f.sync()
  check([])
})

it('替换另一镜的片段后仍占用它的原分镜位置，拆开后仅移除最后一段才排除', () => {
  const f = setup()
  expect(f.fix()).toBe(true)
  const fixed = f.rows()[0]!.source
  expect(editSequenceInstance(f.doc, f.id, f.second, { sound: 'mix' })).toBe(true)
  expect(replaceSequenceSegment(f.doc, f.id, f.second, fixed, undefined, 'canvas')).toBe(true)
  const tail = splitSequenceInstance(f.doc, f.id, f.second, 1)!
  expect(removeSequenceInstance(f.doc, f.id, f.second)).toBe(true)
  f.sync()
  expect(studioCutSources(f.doc.get(f.id))).toEqual([])
  expect(f.preview().map((clip) => [clip.shot.videoId, clip.from])).toEqual([
    [old, 0],
    [old, 1],
  ])
  expect(removeSequenceInstance(f.doc, f.id, tail)).toBe(true)
  f.sync()
  expect(studioCutSources(f.doc.get(f.id))).toEqual([f.shots()[1]!.video!.id])
  expect(f.preview().map((clip) => clip.shot.videoId)).toEqual([old])
})

it('固定后移镜头与导出都使用固定版本，移除的镜头不参与配音提示', async () => {
  const f = setup()
  const shot = f.shots()[0]!
  expect(f.fix()).toBe(true)
  moveShots(f.engine, [shot], 2)
  expect(f.read().map((row) => row.clip.assetId)).toEqual([B, old])
  for (const item of f.shots()) setResults(f.doc, item.voices[0]!.node!.id, [])
  expect(removeSequenceInstance(f.doc, f.id, f.second)).toBe(true)
  setResults(f.doc, shot.video!.id, [])
  expect(filmScope(f.boards(), f.preview()).silent).toBe(0)
  const run = vi.spyOn(api, 'runNode').mockResolvedValue({ runId: 'export' })
  await exportFilm(f.engine, f.boards())
  expect(run.mock.calls).toEqual([['canvas', f.id, {}]])
  expect(f.read().map((row) => row.clip.assetId)).toEqual([old])
})

it('手动不配与跨镜指定对白在重新展开、同步及复制后保持，选择自动可恢复跟随', () => {
  const f = setup(['第一句', '第二句'])
  const voice = f.rows()[0]!.dialogue!
  expect(editSequenceInstance(f.doc, f.id, f.first, { dialogue: '' })).toBe(true)
  expect(editSequenceInstance(f.doc, f.id, f.second, { dialogue: voice })).toBe(true)
  f.expand()
  f.sync()
  expect(f.read().map((row) => row.dialogue?.assetId)).toEqual([undefined, '第一句'])
  expect(f.preview().map((clip) => clip.voiceIds)).toEqual([[], ['第一句']])
  let i = 0
  const copy = copySequenceParams(f.doc.get(f.id)!.params!, new Map(), () => String(++i))
  expect(copy.studioManualDialogue).toEqual(['1', '2'])
  expect(editSequenceInstance(f.doc, f.id, f.first, { dialogue: undefined })).toBe(true)
  f.sync()
  expect(manualDialogueClips(f.doc.get(f.id))).toEqual([f.second])
  expect(f.preview().map((clip) => clip.voiceIds)).toEqual([['第一句', '第二句'], ['第一句']])
})

it.each([
  ['旁白：第二句', ['line-1'], ['第二句'], []],
  ['旁白：第二句\n旁白：第一句', ['line-1', 'line-0'], ['第二句', '第一句'], []],
  [
    '旁白：第一句\n旁白：新增\n旁白：第二句',
    ['line-0', expect.any(String), 'line-1'],
    ['第一句', '第二句'],
    ['新增'],
  ],
] as const)('同角色台词整段编辑后按原文保留对应配音和身份 (%s)', (text, ids, audio, missing) => {
  const f = setup(['第一句', '第二句'])
  const view = renderApp(
    <ShotPanel
      engine={f.engine}
      shot={f.shots()[0]!}
      all={f.shots()}
      stage="image"
      subjects={[]}
    />,
  )
  const box = view.getByLabelText('台词')
  box.focus()
  fireEvent.change(box, { target: { value: text } })
  fireEvent.focusOut(box)
  f.sync()
  const saved = f.shots()[0]!.shot.dialogue.map((d) => d.id)
  expect(saved).toEqual(ids)
  expect(new Set(saved).size).toBe(saved.length)
  expect(missingVoices(f.shots()).map((voice) => voice.text)).toEqual(missing)
  expect(f.preview()[0]!.voiceIds).toEqual(audio)
})

it('自动分配的片段会跟随稍后生成的配音，手动不配的片段不会', () => {
  const f = setup()
  const voices = f.shots().map((shot) => shot.voices[0]!.node!.id)
  for (const id of voices) setResults(f.doc, id, [])
  f.sync()
  expect(f.preview().map((clip) => clip.voiceIds)).toEqual([[], []])
  expect(editSequenceInstance(f.doc, f.id, f.first, { dialogue: '' })).toBe(true)
  for (const id of voices)
    setResults(f.doc, id, [
      { id, runId: id, port: 'audio', at: 2, value: { type: 'audio', assetId: id } },
    ])
  f.sync()
  expect(f.read().map((row) => row.dialogue?.assetId)).toEqual([undefined, voices[1]])
  expect(f.preview().map((clip) => clip.voiceIds)).toEqual([[], [voices[1]]])
})

it('素材库追加与上传超过历史限额时仍保留固定结果及同组尾帧', async () => {
  const f = setup()
  const shot = f.shots()[0]!
  const id = shot.video!.id
  setResults(f.doc, id, [
    ...Array.from({ length: MAX_RESULTS - 2 }, (_, i) => video(String(i))),
    ...pair,
  ])
  expect(f.fix()).toBe(true)
  addShotTake(f.engine, shot, 'video', asset('d'.repeat(64)))
  const kept = () => f.doc.get(id)!.results!.map((r) => r.id)
  expect(kept()).toEqual(expect.arrayContaining([old, 'tail']))
  vi.spyOn(api, 'upload').mockResolvedValue(asset('e'.repeat(64)))
  await uploadShotMedia(f.engine, shot, 'video', new File([], 'new.mp4', { type: 'video/mp4' }))
  expect(kept()).toHaveLength(MAX_RESULTS + 2)
  expect(kept()).toEqual(expect.arrayContaining([old, 'tail']))
})

it.each([
  ['native', false, 0.4, false],
  ['voice', false, 0, true],
  ['mix', false, 0.4, true],
  ['mix', true, 0.4, false],
] as const)('成片播放使用精剪的模式 %s、对白选择 %s 和逐段音量', (sound, off, volume, voice) => {
  const f = setup()
  setParams(f.doc, f.id, { clipVolume: 0.8, dialogueVolume: 0.6 })
  expect(
    editSequenceInstance(f.doc, f.id, f.first, {
      sound,
      volume: 0.5,
      ...(off ? { dialogue: '' } : {}),
    }),
  ).toBe(true)
  const playback: [string, number][] = []
  vi.spyOn(api, 'assetMeta').mockImplementation(async (id) => asset(id))
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    playback.push([this.tagName, this.volume])
  })
  const view = renderApp(<FilmView engine={f.engine} boards={f.boards()} />)
  fireEvent.click(view.getByRole('button', { name: '播放' }))
  expect(playback).toEqual(
    voice
      ? [
          ['VIDEO', volume],
          ['AUDIO', 0.6],
        ]
      : [['VIDEO', volume]],
  )
})
