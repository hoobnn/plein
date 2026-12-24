import type { Engine } from '@plein/canvas-core'
import type { ShotSource } from '../storyboard/model'
import { switchMode } from '../../stores/canvas'
import { SUBJECT_KINDS } from './model'
import { focusShot, useStudio } from './store'

/** 打开节点对应的镜头或主体；画布上的其他内容返回 false，由画布页显示。 */
export function revealInStudio(engine: Engine, nodeId: string): boolean {
  const node = engine.doc.get(nodeId)
  const source = node?.params?.source as ShotSource | undefined
  if (source?.storyboard && source.shot && !source.detached) {
    focusShot(`${source.storyboard}/${source.shot}`, source.role === 'image' ? 'image' : 'video')
    return true
  }
  const isSubject = (id: string) =>
    SUBJECT_KINDS.some((kind) => kind.type === engine.doc.get(id)?.nodeType)
  const subject = isSubject(nodeId)
    ? nodeId
    : [...engine.doc.edges()].find((edge) => edge.from[0] === nodeId && isSubject(edge.to[0]))
        ?.to[0]
  if (!subject) return false
  useStudio.getState().selectSubject(subject)
  switchMode('subjects')
  return true
}
