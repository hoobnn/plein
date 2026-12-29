import {
  connect,
  createElement,
  manualDialogueClips,
  sequenceInstancesOf,
  studioCutSources,
} from '@plein/doc'
import { box, node, openDoc } from '@plein/doc/testing'
import { expect, it } from 'vite-plus/test'
import type { CapabilityContext } from './define'
import { CapabilityRegistry } from './registry'
import { sequenceCapabilities } from './sequence'

it('直接替换旧版镜头时明确选择声道，复制后保留叙事位置，最后一次移除才排除原镜头', async () => {
  const doc = openDoc()
  try {
    const ctx: CapabilityContext = {
      canvasId: 'canvas',
      withDoc: (fn) => fn(doc),
      assetMeta: () => undefined,
      nodes: {
        latest: () => undefined,
        all: () => [],
        models: () => [],
        defaultModel: () => '',
        prompts: () => [],
      },
    }
    const source = createElement(
      doc,
      node({
        nodeType: 'plein/video',
        params: { source: { role: 'video', storyboard: 'board', shot: 'shot' } },
        ports: { inputs: [], outputs: [{ id: 'video', label: '视频', type: 'video' }] },
      }),
    )
    const id = createElement(
      doc,
      node({
        nodeType: 'plein/sequence',
        nodeVersion: 2,
        params: { instanceVersion: 2, clips: [] },
        ports: {
          inputs: [{ id: 'clips', label: '镜头', type: 'video', multiple: true }],
          outputs: [],
        },
      }),
    )
    const edge = connect(doc, [source, 'video'], [id, 'clips'])!
    const assetId = 'a'.repeat(64)
    const fixed = createElement(
      doc,
      box({
        kind: 'video',
        assetId,
        videoSegment: {
          version: 1,
          segmentId: 'fixed',
          asset: { assetId, kind: 'video' },
          duration: 4,
        },
      }),
    )
    const registry = new CapabilityRegistry(sequenceCapabilities)
    const rows = () => sequenceInstancesOf(doc.get(id)!)
    const edit = async (args: Record<string, unknown>) => {
      const { version } = (await registry.invoke('get_sequence', ctx, { id })) as {
        version: string
      }
      return registry.invoke('edit_sequence', ctx, { id, expected_version: version, ...args })
    }
    const clip_id = rows()[0]!.clipInstanceId
    const replace = { action: 'replace', clip_id, video_id: fixed }
    await expect(edit(replace)).rejects.toThrow('明确指定 sound')
    expect(doc.getEdge(edge.id)).toEqual(edge)
    await edit({
      action: 'edit',
      clip_id,
      patch: { in: 0.5, out: 3, dialogue: 'd1', more: ['d2', 'd3'] },
    })
    await edit({ action: 'edit', clip_id, patch: { dialogue: 'd2' } })
    expect(manualDialogueClips(doc.get(id))).toEqual([clip_id])
    await edit({ ...replace, sound: 'mix' })
    const narrative = { canvasId: 'canvas', boardId: 'board', shotId: 'shot' }
    expect(rows()[0]).toMatchObject({
      clipInstanceId: clip_id,
      source: fixed,
      sound: 'mix',
      in: 0.5,
      out: 3,
      dialogue: 'd2',
      more: ['d3'],
      narrative,
    })
    expect(doc.getEdge(edge.id)).toBeUndefined()
    await edit(replace)
    expect(rows()[0]!.sound).toBe('mix')
    await edit({ action: 'duplicate', clip_id, sound: 'native' })
    const second = rows()[1]!
    expect(second).toMatchObject({
      source: fixed,
      narrative,
      sound: 'native',
      dialogue: '',
      more: [],
    })
    expect(second.clipInstanceId).not.toBe(clip_id)
    await edit({ action: 'remove', clip_id })
    expect(studioCutSources(doc.get(id))).toEqual([])
    await edit({ action: 'remove', clip_id: second.clipInstanceId })
    expect(studioCutSources(doc.get(id))).toEqual([source])
  } finally {
    doc.destroy()
    doc.ydoc.destroy()
  }
})
