import { addResults, createElement, currentResult, setParent } from '@plein/doc'
import { AI_SCENE_TYPE } from '@plein/nodes'
import { PREPARED_INPUT_VERSION, type AgentApprovalMode, type PreparedInput } from '@plein/protocol'
import { expect, it, onTestFinished, vi } from 'vite-plus/test'
import { addNode, bootServer, createCanvas } from '../testing'
import { Approvals } from './approvals'
import { AgentChanges } from './changes'
import { TurnExecution } from './execution'
import { callTool } from './mcp'
import { agentTools } from './tools'

async function fixture(mode: AgentApprovalMode = 'rules') {
  const { server } = await bootServer()
  const { id: canvasId, doc } = await createCanvas(server)
  const execution = new TurnExecution(
    'trial',
    () => true,
    () => {},
  )
  const changes = new AgentChanges('trial', canvasId, 'local', server.rooms, server.runs)
  const approvals = new Approvals(() => {})
  const tools = agentTools(
    {
      canvasId,
      ownerId: 'local',
      rooms: server.rooms,
      runs: server.runs,
      host: server.plugins,
      assets: server.assets,
      execution,
      origin: changes.origin,
    },
    { changes, approvals, mode: () => mode },
  )
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(
      tools.find((t) => t.name === name)!,
      args,
    )
    const text = result.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
    return { error: !!result.isError, text, json: () => JSON.parse(text) }
  }
  const create = async () =>
    (await call('create_element', { kind: 'markdown', text: '临时' })).json().id as string
  const group = async (ids: string[]) =>
    (await call('group_elements', { ids })).json().frame_id as string
  const original = () =>
    createElement(doc, {
      kind: 'markdown',
      name: '旧名称',
      text: '原记录',
      x: 0,
      y: 0,
      w: 80,
      h: 80,
    })
  changes.begin('first')
  onTestFinished(() => {
    approvals.expireAll()
    changes.release()
    doc.destroy()
  })
  return { doc, canvasId, runs: server.runs, changes, approvals, call, create, group, original }
}

it('自动模式仍确认 AI 拉片，审批期间输入变化时不提交', async () => {
  const { doc, canvasId, runs, call, approvals } = await fixture('auto')
  const id = addNode(doc, AI_SCENE_TYPE)
  const input: PreparedInput = {
    v: PREPARED_INPUT_VERSION,
    preparedAt: Date.now(),
    nodeId: id,
    nodeType: AI_SCENE_TYPE,
    status: 'ready',
    inputHash: 'reviewed',
    params: {},
    inputs: {},
    refs: [],
    notices: [],
    blocked: [],
  }
  const preview = vi.spyOn(runs, 'preview').mockResolvedValue(input)
  onTestFinished(() => {
    preview.mockRestore()
  })
  const args = { id, expected_input_hash: input.inputHash }
  const request = (await call('run_node', args)).json()
  expect(request).toMatchObject({ status: 'needs_approval', inputHash: input.inputHash })
  expect(approvals.get(request.approval_id)?.ids).toEqual([id])
  expect(runs.list(canvasId).jobs).toHaveLength(0)
  preview.mockResolvedValue({ ...input, inputHash: 'changed' })
  const result = call('await_approval', { approval_id: request.approval_id })
  approvals.decide(request.approval_id, true)
  expect((await result).text).toContain('实际输入已变化')
  expect(runs.list(canvasId).jobs).toHaveLength(0)
})

it('新框中的旧元素按实际删除范围确认，嵌套和重复选中不重复计数', async () => {
  const { doc, call, original, create, group, approvals, changes } = await fixture()
  const a = original(),
    b = original()
  const inner = await group([a, await create()])
  const outer = await group([inner, b])
  const request = (await call('delete_elements', { ids: [outer, inner] })).json()
  expect(request.status).toBe('needs_approval')
  expect(approvals.get(request.approval_id)?.ids.sort()).toEqual([a, b].sort())
  expect(doc.has(a) && doc.has(b)).toBe(true)
  approvals.decide(request.approval_id, true)
  const result = await call('await_approval', { approval_id: request.approval_id })
  expect(result.text).toBe('已删除 5 个元素')
  expect([...doc.elements()]).toHaveLength(0)
  expect(changes.end()?.deleted.sort()).toEqual([a, b].sort())
})

it('批准前新增的后代不能被旧确认单一并删除', async () => {
  const { doc, call, original, group, approvals } = await fixture()
  const a = original(),
    b = original(),
    extra = original()
  const frame = await group([a, b])
  const { approval_id } = (await call('delete_elements', { ids: [frame] })).json()
  setParent(doc, [extra], frame)
  const result = call('await_approval', { approval_id })
  approvals.decide(approval_id, true)
  expect((await result).text).toContain('范围已变化')
  expect([...doc.elements()]).toHaveLength(4)
})

it('完全新建的组可直接删除，净空的回合不会挡住上一轮撤销', async () => {
  const { doc, changes, call, create, group } = await fixture()
  const first = await create()
  changes.end()
  changes.begin('second')
  const frame = await group([await create(), await create()])
  expect((await call('delete_elements', { ids: [frame] })).text).toBe('已删除 3 个元素')
  expect(changes.end()).toBeNull()
  expect(changes.canUndo('second')).toBe(false)
  expect(changes.canUndo('first')).toBe(true)
  expect(doc.has(first)).toBe(true)
  expect(changes.undoTurn('first')).toBe(true)
  expect(doc.has(first)).toBe(false)
})

it('一轮内连续失败的建节点与组合编辑都没有中间写入，先前成功的修改保留', async () => {
  const { doc, changes, original, create, call } = await fixture()
  const existing = original()
  const kept = await create()
  for (const input of [{ from: 'missing' }, { from: existing, from_port: 'bad' }]) {
    const result = await call('create_node', {
      type: 'plein/image',
      inputs: [{ from: existing }, input],
    })
    expect(result.error).toBe(true)
    expect([...doc.elements()]).toHaveLength(2)
    expect([...doc.edges()]).toHaveLength(0)
  }
  const failed = await call('update_element', { id: existing, text: '新正文', name: '错误@名字' })
  expect(failed.error).toBe(true)
  expect(doc.get(existing)).toMatchObject({ text: '原记录', name: '旧名称' })
  expect(changes.end()).toMatchObject({ created: [kept], updated: [], deleted: [], edges: 0 })
  changes.begin('next')
  expect((await call('update_element', { id: existing, text: '成功', name: '新名称' })).error).toBe(
    false,
  )
  expect(doc.get(existing)).toMatchObject({ text: '成功', name: '新名称' })
  expect(
    (await call('create_node', { type: 'plein/image', inputs: [{ from: existing }] })).error,
  ).toBe(false)
  expect([...doc.edges()]).toHaveLength(1)
})

it('更正判废需要准确候选与最新结论版本，默认回落的输出保持不变', async () => {
  const { doc, call } = await fixture()
  const id = addNode(doc, 'plein/image')
  addResults(
    doc,
    id,
    ['a', 'b'].map((k, i) => ({
      id: k,
      at: i,
      runId: 'r',
      port: 'images',
      value: { type: 'image' as const, assetId: 'asset-' + k },
    })),
  )
  const active = currentResult(doc.get(id)!)!
  const target = { id, asset_id: 'asset-' + active.id, result_id: active.id }
  const review = (params: Record<string, unknown>) =>
    call('review_candidate', { ...target, ...params })
  const old = (await review({ status: 'rejected', note: '检查中' })).json()
  const now = (await review({ status: 'rejected', note: '已复核' })).json()
  expect(now.at).toBeGreaterThan(old.at)
  expect(doc.get(id)?.adopted).toBeNull()
  const correction = { status: 'usable', expected_rejected_at: now.at }
  for (const params of [
    { status: 'usable' },
    { ...correction, expected_rejected_at: old.at },
    { ...correction, asset_id: 'other' },
    { ...correction, result_id: 'missing' },
  ])
    expect((await review(params)).error).toBe(true)
  expect((await call('adopt_result', { id, result_id: active.id })).error).toBe(true)
  await call('adopt_result', { id, result_id: null })
  const fallback = currentResult(doc.get(id)!)!.id
  expect(fallback).not.toBe(active.id)
  expect((await review(correction)).error).toBe(false)
  expect(currentResult(doc.get(id)!)?.id).toBe(fallback)
  expect((await review(correction)).error).toBe(true)
  expect((await call('adopt_result', { id, result_id: active.id })).error).toBe(false)
  expect(currentResult(doc.get(id)!)?.id).toBe(active.id)
})
