import { Camera, EdgeLayer, Scene, Selection, union } from '@plein/canvas-core'
import { connect, createElements } from '@plein/doc'
import { box, node, openDoc } from '@plein/doc/testing'
import type { Page } from '@playwright/test'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { prepareDemoMedia, prepareRunningCards } from './fixtures'

const page = {
  evaluate: async (probe: (arg: unknown) => unknown, arg: unknown) => probe(arg),
} as unknown as Page

afterEach(() => vi.unstubAllGlobals())

test('只修正旧基线全部为音频的演示，保留新夹具的内容校验', async () => {
  const doc = openDoc()
  try {
    vi.stubGlobal('window', { __plein: { engine: { doc } } })
    const ids = createElements(
      doc,
      Array.from({ length: 4 }, () => box({ kind: 'audio' })),
    )
    await expect(prepareDemoMedia(page, false)).rejects.toThrow(/alternate/)
    await prepareDemoMedia(page, true)
    expect([...doc.elements()].map((el) => el.kind)).toEqual(['video', 'audio', 'video', 'audio'])
    await prepareDemoMedia(page, false)
    doc.mutable(ids[0]!)!.set('kind', 'audio')
    await expect(prepareDemoMedia(page, true)).rejects.toThrow(/alternate/)
  } finally {
    doc.destroy()
  }
})

// 使用真实文档、空间索引、相机和 Pixi 连线层。只模拟浏览器帧和 DOM 卡片边界。
test.each(['visible', 'missing-card', 'offscreen', 'static-edges'])(
  '运行卡基准检查 %s',
  async (mode) => {
    const doc = openDoc()
    const ids = createElements(
      doc,
      Array.from({ length: 20 }, (_, i) => node({ x: i * 1280, y: 9000, w: 240, h: 180 })),
    )
    for (let i = 1; i < ids.length; i++)
      if (i % 5 !== 0) connect(doc, [ids[i - 1]!, 'out'], [ids[i]!, 'in'])
    doc.flush()
    const scene = new Scene(doc)
    const camera = new Camera()
    camera.setViewport(1440, 900)
    const edges = new EdgeLayer(scene, camera, new Selection())
    try {
      const engine = {
        camera,
        scene,
        doc,
        edges,
        highDetail: true,
        get visibleIds() {
          return new Set(scene.query(camera.viewRect))
        },
        zoomToFit(focus: Iterable<string>, padding: number) {
          scene.rebuild()
          const rects = [...focus].map((id) => scene.rect(id)!)
          camera.fit(union(rects)!, padding)
          if (mode === 'offscreen') camera.panBy(0, 5000)
        },
      }
      vi.stubGlobal('window', { __plein: { engine } })
      vi.stubGlobal('innerWidth', 1440)
      vi.stubGlobal('innerHeight', 900)
      vi.stubGlobal('document', {
        querySelectorAll: () =>
          ids.slice(mode === 'missing-card' ? 1 : 0).map((id) => ({
            checkVisibility: () =>
              doc.get(id)?.run?.status === 'running' && doc.get(id)?.nodeType === 'plein/image',
            getBoundingClientRect() {
              const { x, y, w, h } = scene.rect(id)!
              const { x: left, y: top } = camera.worldToScreen(x, y)
              return {
                left,
                top,
                right: left + w * camera.zoom,
                bottom: top + h * camera.zoom,
                width: w * camera.zoom,
                height: h * camera.zoom,
              }
            },
          })),
      })
      let frame = 0
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frame++
        if (frame === 1 || mode !== 'static-edges') edges.update()
        callback(frame * 16)
        return frame
      })
      const sample = prepareRunningCards(page)
      if (mode === 'visible')
        await expect(sample).resolves.toEqual({
          visible: 20,
          mounted: 20,
          onScreen: 20,
          connected: 16,
          flowUpdated: true,
        })
      else await expect(sample).rejects.toThrow(/running cards/)
    } finally {
      edges.destroy()
      doc.destroy()
    }
  },
)
