// @vitest-environment happy-dom
import { API, externalMediaPath, LOCAL_PRINCIPAL } from '@plein/protocol'
import { expect, it } from 'vite-plus/test'
import { useSession } from '../../stores/session'
import { useCanvas } from '../../stores/canvas'
import { mockFetch } from '../../testing/fetch'
import { act, renderApp, screen, waitFor } from '../../testing/render'
import { UploadMedia } from './UploadMedia'

it('首次选项目，换候选后一键上传当前原件，另一张画布不会沿用目标', async () => {
  const canvasId = 'canvas'
  const target = '074af812-57ec-45ea-a82f-e41998cf3252'
  const writes: unknown[] = []
  mockFetch(async (req) => {
    const path = new URL(req.url).pathname
    if (path === externalMediaPath(canvasId, 'receipts')) return Response.json([])
    if (path === API.externalCanvas(canvasId, 'projects'))
      return Response.json([{ id: target, title: '秋日' }])
    if (path === externalMediaPath(canvasId, 'upload')) {
      writes.push(await req.json())
      return Response.json({ scope: 'project', resourceId: 'result' })
    }
  })
  useSession.setState({
    status: 'ready',
    info: {
      principal: LOCAL_PRINCIPAL,
      authRequired: false,
      needsSetup: false,
      externalCanvas: true,
    },
  })
  useCanvas.setState({ canvasId })
  const button = (id: string) => <UploadMedia assetId={id.repeat(64)} className="" name="候选" />
  const { user, rerender } = renderApp(button('a'))
  await user.click(screen.getByRole('button', { name: '上传到线上画布' }))
  await user.click(await screen.findByRole('combobox', { name: '目标项目' }))
  await user.click(await screen.findByRole('option', { name: '秋日' }))
  expect(writes).toEqual([])
  await user.click(screen.getByRole('button', { name: '上传到项目素材库' }))
  await screen.findByRole('button', { name: /上传到即梦全能画布/ })
  rerender(button('b'))
  await user.click(screen.getByRole('button', { name: /上传到即梦全能画布/ }))
  await waitFor(() =>
    expect(writes).toEqual(
      ['a', 'b'].map((id) => ({ provider: 'jimeng-canvas', target, localAssetId: id.repeat(64) })),
    ),
  )
  act(() => useCanvas.setState({ canvasId: 'other' }))
  await screen.findByRole('button', { name: '上传到线上画布' })
})

it('切换画布时取消正在进行的独立上传请求', async () => {
  const canvasId = 'canvas'
  const target = '074af812-57ec-45ea-a82f-e41998cf3252'
  let uploadSignal: AbortSignal | undefined
  mockFetch(async (req) => {
    const path = new URL(req.url).pathname
    if (path === externalMediaPath(canvasId, 'receipts')) return Response.json([])
    if (path === API.externalCanvas(canvasId, 'projects'))
      return Response.json([{ id: target, title: '秋日' }])
    if (path === externalMediaPath(canvasId, 'upload')) {
      uploadSignal = req.signal
      return new Promise<Response>(() => {})
    }
  })
  useSession.setState({
    status: 'ready',
    info: {
      principal: LOCAL_PRINCIPAL,
      authRequired: false,
      needsSetup: false,
      externalCanvas: true,
    },
  })
  useCanvas.setState({ canvasId })
  const { user } = renderApp(<UploadMedia assetId={'a'.repeat(64)} className="" name="候选" />)
  await user.click(screen.getByRole('button', { name: '上传到线上画布' }))
  await user.click(await screen.findByRole('combobox', { name: '目标项目' }))
  await user.click(await screen.findByRole('option', { name: '秋日' }))
  await user.click(screen.getByRole('button', { name: '上传到项目素材库' }))
  await waitFor(() => expect(uploadSignal).toBeDefined())
  act(() => useCanvas.setState({ canvasId: 'other' }))
  await waitFor(() => expect(uploadSignal?.aborted).toBe(true))
})
