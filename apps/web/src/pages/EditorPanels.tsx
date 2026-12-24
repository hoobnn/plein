import { useShallow } from 'zustand/react/shallow'
import { closeSequenceEditor, useCanvas } from '../stores/canvas'
import { DeferredPanel } from '../ui/DeferredPanel'

export function EditorPanels() {
  const { scenePrep, sequence } = useCanvas(
    useShallow((s) => ({
      scenePrep: !!s.scenePrep,
      sequence: !!s.sequence,
    })),
  )
  return (
    <>
      <DeferredPanel
        active={scenePrep}
        load={() => import('../features/scene-prep/ScenePrep').then((m) => m.ScenePrep)}
        props={{}}
        panel={{ name: '场景准备', onClose: () => useCanvas.getState().openScenePrep(null) }}
      />
      <DeferredPanel
        active={sequence}
        load={() => import('../features/sequence/SequenceEditor').then((m) => m.SequenceEditor)}
        props={{}}
        panel={{
          name: '精剪',
          onClose: () => {
            const { engine, sequence: id } = useCanvas.getState()
            closeSequenceEditor(engine, id)
          },
        }}
      />
    </>
  )
}
