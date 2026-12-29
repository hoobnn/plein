// @vitest-environment happy-dom
import {
  connect,
  sequenceInstancesOf,
  splitSequenceInstance,
  removeSequenceInstance,
} from '@plein/doc'
import { expect, it, vi } from 'vite-plus/test'
import { mockResizeObserver } from '../../testing/browser'
import { mockFetch } from '../../testing/fetch'
import { act, renderApp, screen } from '../../testing/render'
import { SequenceEditor } from './SequenceEditor'
import { sequenceFixture } from './testing'

vi.mock('./SequencePreview', () => ({ SequencePreview: () => null }))
vi.mock('./media', async (original) => ({
  ...(await original<typeof import('./media')>()),
  Filmstrip: () => null,
  Waveform: () => null,
}))

it('切分后可选第二个同源镜头，移除时提示重选，也可改回整片时间', async () => {
  mockResizeObserver()
  mockFetch((request) =>
    new URL(request.url).pathname.endsWith('/meta')
      ? Response.json({ duration: 4, videoDuration: 4, kind: 'video' })
      : undefined,
  )
  const f = sequenceFixture({ videos: ['background'] })
  const original = sequenceInstancesOf(f.doc.get(f.id)!)[0]!
  const right = splitSequenceInstance(f.doc, f.id, original.clipInstanceId, 2)
  expect(right).toBeTruthy()
  const source = f.add({ kind: 'video', assetId: 'overlay' })
  connect(f.doc, [source, 'video'], [f.id, 'overlays'])
  f.patch({ overlays: [{ id: 'layer', source, duration: 1, start: 0.5 }] })
  const { user } = renderApp(<SequenceEditor />)
  await user.click(screen.getByRole('button', { name: '叠加' }))
  const binding = screen.getByRole('combobox', { name: '叠加时间绑定' })
  await user.click(binding)
  await user.click(await screen.findByRole('option', { name: '2. 视频 1' }))
  expect(f.params().overlays).toMatchObject([{ clipInstanceId: right }])
  expect(binding.textContent).toContain('2. 视频 1')
  act(() => {
    removeSequenceInstance(f.doc, f.id, right!)
    f.refresh()
  })
  expect(binding.textContent).toContain('请重新选择')
  await user.click(binding)
  await user.click(await screen.findByRole('option', { name: /整部成片/ }))
  const [saved] = f.params().overlays as Record<string, unknown>[]
  expect(saved).not.toHaveProperty('clip')
  expect(saved).not.toHaveProperty('clipInstanceId')
})
