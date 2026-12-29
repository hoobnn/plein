import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page, Request } from 'playwright-core'
import { describe, expect, it, vi } from 'vite-plus/test'
import { noteGuard, publicationName, publishFile } from './editor'
import {
  decodeGraph,
  graphSchema,
  klingProjects,
  klingCanvasUrl,
  klingResource,
  readNote,
  writeNote,
} from './graph'

describe('可灵 v4 画布', () => {
  it('项目列表保留大整数 ID，置顶与普通列表去重，跳过预留空工作区', () => {
    const p = { id: '90071992547409932', name: '开场', status: 0 }
    const projects = klingProjects({
      pinned: { items: [p] },
      normal: { items: [p, { ...p, status: 1, id: '8' }] },
    })
    expect(projects).toEqual([{ id: p.id, title: '开场' }])
  })

  it('标题和 Markdown 正文可逆，普通便签的开头、空行与末尾空格不丢失', () => {
    for (const fields of [
      { title: '序章', text: '## 车站\n\n**甲**：出发。  \n> 雨声\n' },
      { title: '', text: '  初稿\n\n' },
      { title: '', text: '# 是正文\n\n文字' },
      { title: '标题', text: '' },
    ])
      expect(readNote(writeNote(fields))).toEqual(fields)
    expect(() => writeNote({ title: '分\n行', text: '内容' })).toThrow('单行')
    expect(() => writeNote({ title: '', text: ' ' })).toThrow('不能为空')
  })

  it('分组折叠为一张卡的多个素材版本，保留布局且不泄漏带签名的下载地址', () => {
    const base = { x: 15, y: 20, width: 80, height: 30, show: true }
    const asset = (id: string) => ({
      ...base,
      id,
      nodeType: 'ASSET',
      parentId: 'slot',
      show: false,
      infoData: {
        materialId: id,
        contentType: 'image',
        resource: { resource: 'https://p4-kling.klingai.com/asset?signature=test' },
      },
    })
    const graph = graphSchema.parse({
      graphId: '8',
      version: 2,
      coverScale: 1.625,
      nodes: [
        { ...base, id: 'frame', nodeType: 'FRAME', label: '画面' },
        { ...base, id: 'card', nodeType: 'GROUP', label: '开场', parentId: 'frame' },
        { ...base, id: 'slot', nodeType: 'GROUP', parentId: 'card', show: false },
        asset('11'),
        asset('12'),
      ],
    })
    const { items, files, groups } = decodeGraph(graph)
    expect(items).toMatchObject([
      { id: 'card', kind: 'image', editable: false, layout: { x: 24.375, width: 130 } },
    ])
    expect(groups).toMatchObject([{ id: 'frame', members: ['card'] }])
    expect(files.map((f) => f.media)).toMatchObject([
      { nodeId: 'card', assetId: '11' },
      { nodeId: 'card', assetId: '12' },
    ])
    expect(JSON.stringify({ items, groups, media: files.map((f) => f.media) })).not.toContain(
      'signature',
    )
    graph.nodes.push(asset('12'))
    expect(() => decodeGraph(graph)).toThrow('重复')
  })

  it('拒绝可灵以外的地址、非 HTTPS、用户信息或非默认端口', () => {
    for (const url of [
      'http://p4-kling.klingai.com/x',
      'https://klingai.com.example.org/x',
      'https://a@k.klingai.com/x',
      'https://a.klingai.com:8443/x',
      'https://127.0.0.1/x',
    ])
      expect(klingResource(url)).toBeUndefined()
  })

  it('仅允许已核对的便签写入，拒绝其他项目、节点、混合删除或附带的属性修改', () => {
    const op = { action: 'UPDATE_CANVAS', payload: { nodeId: 'a', text: '新正文' } }
    const req = (ops: unknown[], target = '55') =>
      ({
        url: () => 'https://klingai.com/api/creation/v4/canvas-graphs/ops?graphId=' + target,
        method: () => 'POST',
        postDataJSON: () => ({ ops }),
      }) as Request
    const guard = noteGuard('55', '新正文', 'a')
    expect(guard.check(req([op]))).toBe(true)
    expect(guard.check(req([op], '56'))).toBe(false)
    for (const payload of [
      { nodeId: 'b', text: '新正文' },
      { ...op.payload, x: 12 },
      { nodeId: 'a', text: '别的内容' },
    ])
      expect(guard.check(req([{ ...op, payload }]))).toBe(false)
    const fresh = noteGuard('55', '新正文')
    const create = { action: 'CREATE_CANVAS', payload: { nodeId: 'a', nodeType: 'NOTE' } }
    expect(
      fresh.check(req([create, { action: 'DELETE_CANVAS', payload: { nodeId: 'other' } }])),
    ).toBe(false)
    expect(fresh.id()).toBeUndefined()
    expect(fresh.check(req([create]))).toBe(true)
    expect(fresh.check(req([op]))).toBe(true)
    expect(fresh.check(req([create]))).toBe(false)
  })

  it('发布原件的文件名由服务端格式和操作标识构成，不能借标题改变路径或扩展名', () => {
    const source = { path: '/tmp/source.png', title: '../../镜头.png', kind: 'image' as const }
    expect(publicationName(source, 'abc')).toBe('镜头-plein-abc.png')
    expect(() => publicationName({ ...source, path: '/tmp/source.webp' }, 'abc')).toThrow()
  })
})

it('本地上传对话框打开期间取消时，不向可灵交付本地文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plein-upload-test-'))
  const path = join(dir, 'frame.png')
  const cancel = new AbortController()
  const setFiles = vi.fn()
  const page = {
    url: () => klingCanvasUrl + '?project=7',
    waitForEvent: async () => ({ setFiles }),
    locator: () => ({ click: async () => cancel.abort() }),
  } as unknown as Page
  try {
    await writeFile(path, 'placeholder')
    await expect(
      publishFile(
        page,
        { graphId: '7', version: 1, nodes: [] },
        { kind: 'image', title: '一帧', path },
        'operation',
        false,
        cancel.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(setFiles).not.toHaveBeenCalled()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
