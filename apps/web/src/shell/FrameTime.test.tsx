// @vitest-environment happy-dom
import { createElement } from '@plein/doc'
import { openDoc } from '@plein/doc/testing'
import { videoNode } from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import type { Catalog } from '@plein/protocol'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { api } from '../api/client'
import { useCanvas } from '../stores/canvas'
import { mockFetch } from '../testing/fetch'
import { renderApp, screen, waitFor } from '../testing/render'
import { mediaTestEngine } from './media-tools/testEngine'
import { ResultActions } from './ResultBar'

const docs: ReturnType<typeof openDoc>[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const doc of docs.splice(0)) doc.destroy()
})

it.each(['抽帧', '续镜', '手动修改'])(
  '%s：片尾附近的默认值保留播放头精度，用户输入覆盖默认值',
  async (mode) => {
    const doc = openDoc()
    docs.push(doc)
    const media = { kind: 'video' as const, assetId: 'source' }
    const id = createElement(doc, { ...media, x: 0, y: 0, w: 120, h: 100 })
    const engine = mediaTestEngine(doc)
    engine.selection.values = () => [id]
    useCanvas.setState({ engine, canvasId: 'canvas' })
    const catalog = {
      nodes: [{ ...describeNode(videoNode, 'plein/core'), executable: true }],
    } as unknown as Catalog
    mockFetch((request) => {
      const path = new URL(request.url).pathname
      if (path === '/api/media/caps')
        return Response.json({ ffmpeg: true, subtitles: false, rubberband: false })
      if (path.endsWith('/meta'))
        return Response.json({ id: 'source', kind: 'video', width: 120, height: 100, duration: 10 })
    })
    // 仅核对发给媒体服务的时间，无需真实视频或取帧。
    const derive = vi.spyOn(api, 'mediaDerive').mockRejectedValue(new Error('已捕获取帧请求'))
    const { user } = renderApp(
      <>
        <div data-player-el={id}>
          <video muted />
        </div>
        <ResultActions
          engine={engine}
          el={doc.get(id)!}
          media={media}
          catalog={catalog}
          remote
          variant="bar"
        />
      </>,
    )
    const playhead = 9.970123
    document.querySelector('video')!.currentTime = playhead
    const continuation = mode === '续镜'
    await user.click(screen.getByRole('button', { name: continuation ? '续镜' : '媒体工具' }))
    if (!continuation) await user.click(await screen.findByRole('button', { name: '抽帧成图片' }))
    const input = screen.getByRole<HTMLInputElement>('textbox', {
      name: continuation ? '从第几秒续' : '第几秒',
    })
    expect(input.value).toBe('0:09.97')
    const submit = screen.getByRole('button', { name: continuation ? '续' : '开始加工' })
    if (mode === '手动修改') {
      await user.clear(input)
      await user.type(input, '10')
      await user.click(submit)
      expect((await screen.findByRole('alert')).textContent).toContain('取帧时间需早于视频末尾')
      expect(derive).not.toHaveBeenCalled()
      await user.clear(input)
      await user.type(input, '9.2')
    }
    await user.click(submit)
    await waitFor(() => expect(derive).toHaveBeenCalledTimes(1))
    expect(derive.mock.calls[0]?.[0]).toMatchObject({
      op: 'frame',
      assetId: 'source',
      at: mode === '手动修改' ? 9.2 : playhead,
    })
  },
)
