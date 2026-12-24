// @vitest-environment happy-dom
import { setParams } from '@plein/doc'
import { expect, it } from 'vite-plus/test'
import { sequenceFixture } from '../sequence/testing'
import { filmClips } from './film'
import type { StudioShot } from './model'

const LINE = '原台词'

function setup() {
  const f = sequenceFixture({ videos: ['asset-a', 'asset-b'] })
  const shots = f.sources.map((id, index) => ({
    key: id,
    videoId: `asset-${index}`,
    video: { id },
    voices: [{ text: LINE }],
    shot: { duration: 4 },
  })) as unknown as StudioShot[]
  const clips = () => f.params().clips as Array<Record<string, unknown>>
  const cues = () =>
    filmClips(f.engine, shots, () => undefined).map((clip) => clip.cues.map((cue) => cue.text))
  return { ...f, clips, cues }
}

it('成片页的字幕和导出一致：没改过用台词，精剪改过用改过的', () => {
  const f = setup()
  expect(f.cues()).toEqual([[LINE], [LINE]])
  const [first, ...rest] = f.clips()
  setParams(f.doc, f.id, { clips: [{ ...first, subtitle: '改过的字幕' }, ...rest] })
  expect(f.cues()).toEqual([['改过的字幕'], [LINE]])
})

it('有逐句字幕轨时按字幕轨显示，隐藏的不显示', () => {
  const f = setup()
  const [a, b] = f.clips().map((clip) => clip.clipInstanceId)
  setParams(f.doc, f.id, {
    subtitleTrack: {
      cues: [
        { id: '1', source: a, start: 0, end: 1, text: '第一句' },
        { id: '2', source: a, start: 1, end: 2, text: '隐藏句', hidden: true },
        { id: '3', source: b, start: 0, end: 1, text: '第二句' },
      ],
    },
  })
  expect(f.cues()).toEqual([['第一句'], ['第二句']])
})

it('剪开的后半段不重复显示同一句台词', () => {
  const f = setup()
  const [first, second] = f.clips()
  setParams(f.doc, f.id, {
    clips: [{ ...first, out: 2 }, { ...first, clipInstanceId: 'half', in: 2 }, second],
  })
  expect(f.cues()).toEqual([[LINE], [], [LINE]])
})
