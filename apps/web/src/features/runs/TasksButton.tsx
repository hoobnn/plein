import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { useActiveRuns } from './Tasks'

/** 顶栏右侧的任务入口：哪个页面都能看到还有几个在生成 */
export function TasksButton() {
  const engine = useCanvas((s) => s.engine)
  const open = useCanvas((s) => s.tasks)
  const running = useActiveRuns(engine)
  return (
    <div className="ui-bar pointer-events-auto flex-none">
      <Button
        variant="toolbar"
        aria-label="任务"
        title={running ? `任务（${running} 个排队或运行中）` : '任务'}
        aria-pressed={open}
        onClick={() => useCanvas.getState().toggleTasks()}
      >
        {running ? <span className="ui-spinner size-4" /> : <Icon name="tasks" />}
        {running > 0 && <span className="text-xs tabular-nums">{running}</span>}
      </Button>
    </div>
  )
}
