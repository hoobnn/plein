// @vitest-environment happy-dom
import {
  addResults,
  adoptResultManually,
  connect,
  createElement,
  currentResult,
  type NodeResult,
  setParam,
  setResults,
  writeRun,
} from '@plein/doc'
import { PREPARED_INPUT_VERSION, type JobInfo } from '@plein/protocol'
import { expect, it, vi } from 'vite-plus/test'
import { api } from '../../api/client'
import { useCanvas } from '../../stores/canvas'
import * as dialog from '../../ui/Dialog'
import { expandShots } from '../storyboard/model'
import { storyboardFixture } from '../storyboard/testing'
import { generateSubjectImage } from './actions'
import { generateVoices } from './film'
import { studioBoards } from './model'
import { redoVoice } from './shots'

function setup() {
  const f = storyboardFixture()
  for (const node of f.catalog.nodes) {
    if (node.type === 'plein/image') node.capability = 'image.generate'
    if (node.type === 'plein/speech') node.capability = 'audio.speech'
  }
  vi.spyOn(api, 'nodeInput').mockImplementation(async (_, nodeId) => ({
    v: PREPARED_INPUT_VERSION,
    nodeId,
    nodeType: f.doc.get(nodeId)!.nodeType!,
    preparedAt: 1,
    status: 'ready',
    inputHash: 'approved-' + nodeId,
    params: {},
    inputs: {},
    refs: [],
    notices: [],
    blocked: [],
  }))
  f.write(
    f.read().map((shot, index) => ({
      ...shot,
      dialogue: [{ id: 'd', character: '旁白', line: '台词' + index }],
    })),
  )
  expandShots(
    f.engine,
    f.board,
    f.read().map((shot) => shot.id),
    f.catalog,
  )
  const board = () => studioBoards(f.engine, f.catalog)[0]!
  return { ...f, board }
}

function retake(type: 'audio' | 'image') {
  const { doc, engine, board } = setup()
  const shot = board().shots[0]!
  const id = type === 'audio' ? shot.voices[0]!.node!.id : shot.image!.id
  const start = () => {
    if (type === 'audio') return redoVoice(engine, id)
    const card = createElement(doc, {
      kind: 'node',
      nodeType: 'plein/character',
      params: {},
      x: 0,
      y: 0,
      w: 300,
      h: 200,
      ports: {
        inputs: [{ id: 'references', label: '输入', type: 'image', multiple: true }],
        outputs: [],
      },
    })
    connect(doc, [id, 'images'], [card, 'references'])
    return generateSubjectImage(engine, card)
  }
  const result = (key: string): NodeResult => ({
    id: key,
    at: 1,
    runId: 'run-' + key,
    port: type === 'audio' ? 'audio' : 'images',
    value: { type, assetId: key },
  })
  const choose = (key: string) => {
    adoptResultManually(doc, id, key)
    doc.flush()
  }
  setResults(doc, id, [result('A'), result('B')])
  choose('A')
  const current = () => currentResult(doc.get(id)!)?.id
  const run = vi.spyOn(api, 'runNode').mockImplementation(async () => {
    writeRun(doc, id, { id: 'run-C', status: 'running', at: 2 })
    doc.flush()
    return { runId: 'run-C' }
  })
  const job: JobInfo = {
    id: 'run-C',
    nodeId: id,
    nodeType: doc.get(id)!.nodeType!,
    status: 'succeeded',
    attempts: 1,
    createdAt: 2,
    recovery: { state: 'stored', held: 'candidate_only', resultIds: ['C'] },
  }
  const lookup = vi.spyOn(api, 'canvasJob').mockResolvedValue(job)
  const finish = () => {
    addResults(doc, id, [result('C')], { adopt: false, canvasId: 'canvas' })
    writeRun(doc, id, { id: 'run-C', status: 'succeeded', at: 3 })
    doc.flush()
  }
  return { doc, id, start, choose, current, run, lookup, job, finish }
}

it.each(['image', 'audio'] as const)('%s 重跑时保留用户最后一次采用的版本', async (type) => {
  const f = retake(type)
  await f.start()
  expect(f.run).toHaveBeenCalledWith('canvas', f.id, { expect: 'approved-' + f.id })
  f.choose('B')
  f.finish()
  expect(f.lookup).not.toHaveBeenCalled()
  expect(f.current()).toBe('B')
})

it.each(['image', 'audio'] as const)(
  '%s 没有人工更改时只自动采用这次任务新生成的候选',
  async (type) => {
    const f = retake(type)
    await f.start()
    f.finish()
    await vi.waitFor(() => expect(f.current()).toBe('C'))
    expect(f.lookup).toHaveBeenCalledWith('canvas', 'run-C')
  },
)

it.each(['image', 'audio'] as const)('%s 核对任务期间重新选择了原版本也应保留', async (type) => {
  const f = retake(type)
  await f.start()
  f.finish()
  expect(f.lookup).toHaveBeenCalledOnce()
  f.choose('B')
  f.choose('A')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(f.current()).toBe('A')
})

it('服务端因输入变化保留的候选不自动采用', async () => {
  const f = retake('audio')
  f.job.recovery!.held = 'input_changed'
  await f.start()
  f.finish()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(f.lookup).toHaveBeenCalledOnce()
  expect(f.current()).toBe('A')
})

it('任务在请求返回前完成也会采用', async () => {
  const completed = retake('audio')
  completed.run.mockImplementationOnce(async () => {
    completed.finish()
    return { runId: 'run-C' }
  })
  await completed.start()
  await vi.waitFor(() => expect(completed.current()).toBe('C'))
})

it.each(['image', 'audio'] as const)('%s 已开始下一次运行，迟到的旧任务不得抢占', async (type) => {
  const superseded = retake(type)
  await superseded.start()
  writeRun(superseded.doc, superseded.id, { id: 'newer', status: 'running', at: 3 })
  superseded.doc.flush()
  superseded.finish()
  expect(superseded.lookup).not.toHaveBeenCalled()
  expect(superseded.current()).toBe('A')
})

it('切换画布后停止跟随任务', async () => {
  const left = retake('audio')
  await left.start()
  useCanvas.setState({ canvasId: 'other' })
  left.finish()
  expect(left.lookup).not.toHaveBeenCalled()
  expect(left.current()).toBe('A')
})

it('只提交确认范围内的缺失台词，跳过同一分镜表的其他镜头', async () => {
  const f = setup()
  const board = f.board()
  const shot = board.shots[0]!
  const submit = vi.spyOn(api, 'runNode').mockResolvedValue({ runId: 'run' })
  await generateVoices(f.engine, [{ ...board, shots: [shot] }], { ask: false })
  const id = shot.voices[0]!.node!.id
  expect(submit.mock.calls).toEqual([['canvas', id, { expect: 'approved-' + id }]])
})

it('确认两镜配音后，第一镜开始运行不会阻止提交另一镜', async () => {
  const f = setup()
  const board = f.board()
  const confirm = vi.spyOn(dialog, 'confirmDialog').mockResolvedValue(true)
  const submit = vi.spyOn(api, 'runNode').mockImplementation(async (_, id) => {
    writeRun(f.doc, id, { id, status: 'running', at: 1 })
    f.doc.flush()
    return { runId: id }
  })
  await generateVoices(f.engine, [board])
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: '生成 2 句配音' }))
  expect(submit.mock.calls).toEqual(
    board.shots.map((shot) => {
      const id = shot.voices[0]!.node!.id
      return ['canvas', id, { expect: 'approved-' + id }]
    }),
  )
})

it('确认前被编辑过的台词与已在运行的台词都不重复提交', async () => {
  const f = setup()
  const board = f.board()
  const submit = vi.spyOn(api, 'runNode').mockResolvedValue({ runId: 'run' })
  vi.spyOn(dialog, 'confirmDialog').mockImplementationOnce(async () => {
    f.write(
      f
        .read()
        .map((shot, i) =>
          i ? shot : { ...shot, dialogue: [{ id: 'd', character: '旁白', line: '变更' }] },
        ),
    )
    writeRun(f.doc, board.shots[1]!.voices[0]!.node!.id, { id: 'other', status: 'running', at: 1 })
    f.doc.flush()
    return true
  })
  await generateVoices(f.engine, [board])
  expect(submit).not.toHaveBeenCalled()
})

it('等待配音输入预检时改了音色，不提交任务也不切换版本', async () => {
  const f = retake('audio')
  const preview = vi.mocked(api.nodeInput).getMockImplementation()!
  vi.mocked(api.nodeInput).mockImplementationOnce(async (...args) => {
    const input = await preview(...args)
    setParam(f.doc, f.id, 'voice', 'changed')
    f.doc.flush()
    return input
  })
  await f.start()
  expect(api.nodeInput).toHaveBeenCalledWith('canvas', f.id)
  expect(f.run).not.toHaveBeenCalled()
  expect(f.current()).toBe('A')
})
