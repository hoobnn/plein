import type { Engine } from '@plein/canvas-core'
import {
  type ComponentType,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useCanvas } from '../stores/canvas'
import { AnimatePresence } from '../ui/motion'

type CanvasState = ReturnType<typeof useCanvas.getState>

export interface NodeEditorPanelProps {
  engine: Engine
  id: string
  onClose(): void
  isCurrent(): boolean
}

type NodeEditorHostProps = (
  | { editor: 'stage' | 'motion'; nodeType: string }
  | { editor: 'script'; nodeType?: never }
) & {
  label: string
  close(state: CanvasState): void
  panel: ComponentType<NodeEditorPanelProps>
}

/** 编辑草稿绑定节点的 Y.Map 实例；协作者用同一个 ID 替换节点时也要重新挂载面板。 */
export function NodeEditorHost({
  nodeType,
  label,
  editor,
  close,
  panel: Panel,
}: NodeEditorHostProps) {
  const engine = useCanvas((state) => state.engine)
  const canvasId = useCanvas((state) => state.canvasId)
  const id = useCanvas((state) => state[editor])
  const readTarget = useCallback(() => {
    const node = id ? engine?.doc.elementMaps.get(id) : undefined
    if (editor === 'script')
      return id && node?.get('kind') === 'markdown' ? engine?.doc.getText(id) : undefined
    return node?.get('nodeType') === nodeType ? node : undefined
  }, [editor, engine, id, nodeType])
  const target = useSyncExternalStore(
    useCallback(
      (notify) => {
        if (!engine || !id) return () => {}
        return engine.doc.subscribe((change) => {
          if (change.elements.has(id)) notify()
        })
      },
      [engine, id],
    ),
    readTarget,
  )
  const [binding, setBinding] = useState({ target, revision: 0 })
  const active = useRef<typeof binding | null>(binding)
  if (binding.target !== target) setBinding({ target, revision: binding.revision + 1 })

  const matchesSelection = useCallback(
    (state: CanvasState) =>
      state.engine === engine && state.canvasId === canvasId && state[editor] === id,
    [engine, canvasId, editor, id],
  )
  useLayoutEffect(() => {
    active.current = binding
    // 即使 React 把同帧的关闭、重开合并成一次渲染，旧面板也必须失效。
    const stop =
      engine && id
        ? useCanvas.subscribe((state) => {
            if (active.current !== binding || matchesSelection(state)) return
            active.current = null
            setBinding((last) => ({ ...last, revision: last.revision + 1 }))
          })
        : undefined
    return () => {
      active.current = null
      stop?.()
    }
  }, [binding, engine, id, matchesSelection])
  const isCurrent = useCallback(() => {
    return (
      !!engine &&
      !!id &&
      active.current === binding &&
      matchesSelection(useCanvas.getState()) &&
      readTarget() === target
    )
  }, [engine, id, binding, matchesSelection, readTarget, target])
  const closeCurrent = useCallback(() => {
    if (!isCurrent()) return false
    close(useCanvas.getState())
    return true
  }, [isCurrent, close])
  useEffect(() => {
    if (!target && closeCurrent())
      useCanvas.getState().notify(`${label}节点已删除或类型已变更，编辑器已关闭`)
  }, [target, closeCurrent, label])

  return (
    <AnimatePresence>
      {engine && id && target && (
        <Suspense fallback={null}>
          <Panel
            key={`${engine.doc.ydoc.guid}:${id}:${binding.revision}`}
            engine={engine}
            id={id}
            isCurrent={isCurrent}
            onClose={closeCurrent}
          />
        </Suspense>
      )}
    </AnimatePresence>
  )
}
