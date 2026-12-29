// @vitest-environment happy-dom
import { expect, it, vi } from 'vite-plus/test'
import { mockResizeObserver } from '../../testing/browser'
import { mockFetch } from '../../testing/fetch'
import { renderApp, screen, waitFor } from '../../testing/render'
import { SequenceEditor } from './SequenceEditor'
import { sequenceFixture } from './testing'

vi.mock('./SequencePreview', () => ({ SequencePreview: () => null }))
vi.mock('./media', async (original) => ({
  ...(await original<typeof import('./media')>()),
  Filmstrip: () => null,
  Waveform: () => null,
}))

it.each([
  ['refetch', false],
  ['refetch', true],
  ['attach', false],
  ['attach', true],
  ['resubmit', true],
] as const)('单条 %s 只续查或重提目标，保留其他对白（已有手工编辑 %s）', async (action, edited) => {
  mockResizeObserver()
  const model = 'plein/mock:audio'
  const assetId = 'a'.repeat(64)
  const other = 'b'.repeat(64)
  const calls: Array<{ path: string; body: unknown }> = []
  const transcripts = { [assetId]: [{ start: 0.25, end: 1.5, text: '已取回' }] }
  mockFetch(async (request) => {
    const url = new URL(request.url)
    const path = url.pathname
    if (path.endsWith('/meta')) return Response.json({ duration: 2 })
    if (path.endsWith('/subtitle-recognition'))
      return Response.json(
        url.searchParams.get('assetId') === other
          ? null
          : {
              model,
              assetId,
              expected: 'revision',
              recovery:
                action === 'refetch'
                  ? { state: 'remote_pending', refetchable: true }
                  : { state: 'submit_unknown', attachable: true },
            },
      )
    if (request.method === 'POST') {
      calls.push({ path, body: await request.json() })
      if (path.endsWith('/subtitle-recover'))
        return Response.json({ ok: true, transcripts: action === 'resubmit' ? {} : transcripts })
      if (path.endsWith('/subtitle-recognize')) return Response.json({ transcripts })
    }
  })
  const f = sequenceFixture({
    animatic: true,
    params: {
      model,
      subtitles: true,
      shots: [assetId, other].map((id, index) => ({
        shotId: 'shot' + index,
        duration: 3,
        dialogue: [{ source: 'line' + index, assetId: id, caption: '台词' + index }],
      })),
    },
  })
  const { user } = renderApp(<SequenceEditor />)
  await user.click(screen.getByRole('button', { name: '字幕' }))
  const create = screen.getByRole<HTMLButtonElement>('button', { name: '按当前台词创建字幕' })
  await waitFor(() => expect(create.disabled).toBe(false))
  if (edited) {
    await user.click(create)
    const text = screen.getByRole('textbox', { name: '镜头 2 字幕 1 文本' })
    await user.clear(text)
    await user.type(text, '手改台词')
  }
  if (action === 'attach') {
    await user.type(screen.getByRole('textbox', { name: '字幕识别平台任务 ID' }), 'existing-task')
    await user.click(screen.getByRole('button', { name: '关联任务并续查' }))
  } else if (action === 'resubmit') {
    await user.click(screen.getByRole('checkbox', { name: /我已在平台核查/ }))
    await user.click(screen.getByRole('button', { name: '确认未受理，重新提交识别' }))
  } else {
    await user.click(screen.getByRole('button', { name: '重新获取识别结果' }))
  }
  await waitFor(() =>
    expect(f.params().subtitleTrack).toMatchObject({
      cues: [
        { source: 'shot0', origin: 'asr', start: 0.25, text: '台词0' },
        edited
          ? { source: 'shot1', origin: 'manual', text: '手改台词' }
          : { source: 'shot1', origin: 'estimated', text: '台词1' },
      ],
    }),
  )
  expect(calls).toHaveLength(action === 'resubmit' ? 2 : 1)
  expect(calls[0]).toMatchObject({
    path: '/api/media/subtitle-recover',
    body: { assetId, cachedAssetIds: [other], operation: { action } },
  })
  if (action === 'resubmit')
    expect(calls[1]).toEqual({
      path: '/api/media/subtitle-recognize',
      body: { model, assetIds: [assetId] },
    })
})
