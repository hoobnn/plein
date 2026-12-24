import type { PleinDoc } from '@plein/doc'
import type { Catalog } from '@plein/protocol'
import { findNode } from '../../canvas/nodes'
import { type ShotSource, shotsOf } from '../storyboard/model'

const ROLE: Partial<Record<ShotSource['role'], string>> = {
  image: '画面',
  video: '视频',
  speech: '配音',
  sfx: '音效',
}

/** 任务显示的名称：镜头的生成节点大多同名，写成「镜头 3 视频」才分得清是哪一个 */
export function taskName(
  doc: PleinDoc,
  catalog: Catalog | null,
  nodeId: string,
  nodeType?: string,
) {
  const el = doc.get(nodeId)
  const source = el?.params?.source as Partial<ShotSource> | undefined
  if (source?.storyboard && source.shot && source.role && !source.detached) {
    const index = shotsOf(doc.get(source.storyboard)).findIndex((shot) => shot.id === source.shot)
    const role = ROLE[source.role]
    if (index >= 0 && role) return `镜头 ${index + 1} ${role}`
  }
  return el?.name ?? findNode(catalog, el?.nodeType ?? nodeType)?.title ?? '节点'
}
