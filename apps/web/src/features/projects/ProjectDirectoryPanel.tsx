import type { Project } from '@plein/protocol'
import { DeferredPanel } from '../../ui/DeferredPanel'

export interface DirectoryPanelProps {
  project: Project | null
  onClose(): void
}

export function ProjectDirectoryPanel(props: DirectoryPanelProps) {
  return (
    <DeferredPanel
      active={!!props.project}
      load={() => import('./ProjectDirectoryDialog').then((m) => m.DirectoryDialog)}
      props={props}
      panel={{ name: '项目目录', onClose: props.onClose }}
    />
  )
}
