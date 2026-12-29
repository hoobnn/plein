import { createElements } from '@plein/doc'
import { box, openDoc } from '@plein/doc/testing'
import { Container, Graphics, Texture, TextureSource } from 'pixi.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { RendererRegistry } from './renderers'
import { Scene } from './scene'
import { ElementViews, OFFSCREEN_BODY_LIMIT, OFFSCREEN_BODY_MS } from './views'
import { TexturePool } from './textures'

function setup(count = 1) {
  const doc = openDoc()
  const ids = createElements(
    doc,
    Array.from({ length: count }, (_, i) => box({ x: i * 1000 })),
  )
  const scene = new Scene(doc)
  const created: {
    display: Container
    initialDetail: boolean | undefined
    destroy: () => void
    update: () => void
  }[] = []
  const registry = new RendererRegistry(false)
  registry.register('image', (_el, ctx) => {
    const display = new Container()
    const destroy = vi.fn(() => display.destroy({ children: true }))
    const update = vi.fn()
    created.push({ display, initialDetail: ctx.initialDetail, destroy, update })
    return { display, update, setDetail: vi.fn(), destroy }
  })
  const views = new ElementViews(scene, registry, {})
  views.sync(scene.rebuild())
  return { doc, ids, scene, views, created }
}

const near = { x: 0, y: 0, w: 200, h: 200 }
const far = { x: 1e9, y: 1e9, w: 200, h: 200 }

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('ElementViews residency', () => {
  it.each([false, true])('原位导入音频时释放旧文本底板并加载波形（短暂离屏 %s）', async (away) => {
    const doc = openDoc()
    const id = createElements(doc, [box({ kind: 'markdown', text: '旧卡片' })])[0]!
    doc.flush()
    const scene = new Scene(doc)
    const registry = new RendererRegistry()
    const create = vi.spyOn(registry, 'create')
    const waveform = new Texture({ source: new TextureSource({ width: 256, height: 64 }) })
    const load = vi.fn(async (_url: string) => waveform)
    const pool = new TexturePool({ load, unload: async () => {}, estimateBytes: () => 65536 })
    const owner = pool.createOwner()
    const views = new ElementViews(scene, registry, {
      textures: owner,
      assetUrl: (asset) => '/' + asset + '/waveform',
    })
    views.sync(scene.rebuild())
    const off = doc.subscribe((change) => views.sync(scene.apply(change)))
    views.cull(near, 1)
    const old = create.mock.results[0]!.value.display
    if (away) {
      views.cull(far, 1)
      views.refreshAll()
    }
    doc.mutable(id)!.set('kind', 'audio')
    doc.mutable(id)!.set('assetId', 'imported')
    doc.flush()
    expect(old.destroyed).toBe(true)
    if (away) expect(views.stats.residentBodies).toBe(0)
    views.cull(near, 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(load).toHaveBeenCalledExactlyOnceWith('http://localhost/imported/waveform')
    expect(views.stats).toMatchObject({
      residentBodies: 1,
      offscreenBodies: 0,
      previews: { total: 1, ready: 1 },
    })
    off()
    views.destroy()
    owner.dispose()
    waveform.destroy(true)
    doc.destroy()
  })

  it('同级裁剪只移出一张文本卡时其余卡片不重绘，跨级时只画一次', () => {
    const doc = openDoc()
    createElements(
      doc,
      Array.from({ length: 100 }, (_, i) => box({ kind: 'markdown', x: i ? i * 120 : -1900 })),
    )
    const scene = new Scene(doc)
    const views = new ElementViews(scene, new RendererRegistry(), {})
    views.sync(scene.rebuild())
    const clear = vi.spyOn(Graphics.prototype, 'clear')
    try {
      const initial = { x: 0, y: 0, w: 12000, h: 8000 }
      views.cull(initial, 0.1)
      expect(clear).toHaveBeenCalledTimes(100)
      clear.mockClear()
      views.cull({ ...initial, x: 1300 }, 0.1)
      expect(views.visibleCount).toBe(99)
      expect(clear).not.toHaveBeenCalled()
      views.cull(initial, 1)
      expect(clear).toHaveBeenCalledTimes(99)
    } finally {
      clear.mockRestore()
      views.destroy()
      doc.destroy()
    }
  })

  it('passes low detail before creation and reuses a body within the offscreen grace', async () => {
    const { doc, views, created } = setup()
    views.cull(near, 0.1)
    expect(created).toHaveLength(1)
    expect(created[0]!.initialDetail).toBe(false)
    views.cull(far, 0.1)
    expect(views.stats).toMatchObject({ residentBodies: 1, visibleBodies: 0, offscreenBodies: 1 })
    await vi.advanceTimersByTimeAsync(OFFSCREEN_BODY_MS - 1)
    expect(created[0]!.destroy).not.toHaveBeenCalled()
    views.cull(near, 0.1)
    await vi.advanceTimersByTimeAsync(OFFSCREEN_BODY_MS)
    expect(created).toHaveLength(1)
    expect(views.stats).toMatchObject({ residentBodies: 1, visibleBodies: 1, offscreenBodies: 0 })
    views.destroy()
    doc.destroy()
  })

  it('expires bodies while the camera is idle, preserves the scene and recreates them on entry', async () => {
    const { doc, ids, scene, views, created } = setup()
    views.cull(near, 1)
    views.cull(far, 1)
    await vi.advanceTimersByTimeAsync(OFFSCREEN_BODY_MS)
    expect(created[0]!.destroy).toHaveBeenCalledTimes(1)
    expect(views.stats.residentBodies).toBe(0)
    expect(scene.query(near)).toContain(ids[0])
    views.cull(near, 1)
    expect(created).toHaveLength(2)
    expect(views.visibleIds.has(ids[0]!)).toBe(true)
    views.destroy()
    await vi.advanceTimersByTimeAsync(OFFSCREEN_BODY_MS * 2)
    expect(created[1]!.destroy).toHaveBeenCalledTimes(1)
    doc.destroy()
  })

  it('refreshes a retained offscreen body after a theme change', () => {
    const { doc, views, created } = setup()
    views.cull(near, 1)
    views.cull(far, 1)
    views.refreshAll()
    expect(created[0]!.update).not.toHaveBeenCalled()
    views.cull(near, 1)
    expect(created[0]!.update).toHaveBeenCalledTimes(1)
    expect(created).toHaveLength(1)
    views.destroy()
    doc.destroy()
  })

  it('小幅平移和缩放沿用上次裁剪，移出余量、放大过多或跨过细节层级才重算', () => {
    const { doc, views } = setup()
    const at = (x: number, scale = 1) => ({ x, y: 0, w: 200 * scale, h: 200 * scale })
    expect(views.covers(at(0), 1)).toBe(false)
    views.cull(at(0), 1)
    expect(views.covers(at(100), 1)).toBe(true)
    expect(views.covers(at(130), 1)).toBe(false)
    expect(views.covers(at(0, 1 / 1.2), 1.2)).toBe(true)
    expect(views.covers(at(0, 1 / 1.5), 1.5)).toBe(false)
    expect(views.covers(at(0), 0.2)).toBe(false)
    views.destroy()
    doc.destroy()
  })

  it('bounds offscreen bodies immediately and tears down the remaining timer', async () => {
    const { doc, views, created } = setup(OFFSCREEN_BODY_LIMIT + 40)
    views.cull({ x: 0, y: 0, w: 1e6, h: 200 }, 1)
    expect(created).toHaveLength(OFFSCREEN_BODY_LIMIT + 40)
    views.cull(far, 1)
    expect(views.stats.offscreenBodies).toBe(OFFSCREEN_BODY_LIMIT)
    expect(created.filter((view) => view.display.destroyed)).toHaveLength(40)
    views.destroy()
    await vi.advanceTimersByTimeAsync(OFFSCREEN_BODY_MS * 2)
    expect(created.every((view) => vi.mocked(view.destroy).mock.calls.length === 1)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    doc.destroy()
  })
})
