import { projectDirectoryUrl, type Project, type ProjectDirectory } from '@plein/protocol'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { json, request } from '../../api/http'
import { directoryOptions } from '../../api/query'
import { desktop } from '../../desktop'
import { Button } from '../../ui/Button'
import { Input } from '../../ui/Input'
import { confirmDialog } from '../../ui/Dialog'
import { stampTime } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { ProjectDialog } from './ProjectDialog'
import type { DirectoryPanelProps } from './ProjectDirectoryPanel'

export function DirectoryDialog({ project, onClose }: DirectoryPanelProps) {
  return (
    <AnimatePresence>
      {project && <DirectoryForm key={project.id} project={project} onClose={onClose} />}
    </AnimatePresence>
  )
}

function DirectoryForm({ project, onClose }: { project: Project; onClose(): void }) {
  const url = projectDirectoryUrl(project.id)
  const field = useId()
  const client = useQueryClient()
  const options = directoryOptions(project.id, true)
  const { queryKey } = options
  const location = useQuery(options)
  const [action, setAction] = useState('')
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const current = location.data
  const path = current?.path
  const input = draft ?? path ?? ''
  const locked = !!action || !!current?.syncing
  async function run(name: string, operation: () => Promise<ProjectDirectory | null | void>) {
    if (locked) return
    setAction(name)
    setError('')
    try {
      const state = await operation()
      if (state) {
        await client.cancelQueries({ queryKey })
        client.setQueryData(queryKey, state)
        setDraft(null)
      }
    } catch (reason) {
      setError(
        (reason as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''),
      )
      void location.refetch()
    } finally {
      setAction('')
    }
  }
  async function remove() {
    if (
      await confirmDialog({
        title: '解除项目目录关联？',
        message: '将停止同步这个项目。目录中已有的副本、共享素材和画布都会保留。',
        confirmLabel: '解除关联',
      })
    ) {
      await run('remove', () => request<ProjectDirectory>(url, json('DELETE')))
    }
  }
  const choose = () =>
    run('choose', () =>
      desktop
        ? desktop.chooseProjectDirectory(project.id)
        : request<ProjectDirectory>(url, json('PUT', { path: input.trim() })),
    )
  const message = error || location.error?.message || current?.error
  return (
    <ProjectDialog
      title="项目目录"
      onClose={onClose}
      actions={
        <>
          {path && (
            <Button
              className="mr-auto"
              variant="danger"
              disabled={locked}
              busy={action === 'remove'}
              onClick={() => void remove()}
            >
              解除关联
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
          {current && (
            <Button
              variant="primary"
              disabled={locked || (!desktop && (!input.trim() || input.trim() === path))}
              busy={action === 'choose'}
              onClick={() => void choose()}
            >
              {desktop ? (path ? '更改项目目录…' : '选择项目目录…') : '保存目录'}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-tight">
        <p className="font-medium break-all">{project.title}</p>
        <p className="text-ink-muted">
          所有画布、引用的素材和检查点会自动保存到所选目录的 Plein
          子文件夹。共享库保留原件，断开设备仍可编辑。{desktop && '另存为时优先使用项目目录。'}
        </p>
      </div>
      {location.isPending && <p role="status">正在读取项目目录…</p>}
      {current && !desktop && (
        <form
          className="ui-field"
          onSubmit={(e) => {
            e.preventDefault()
            if (input.trim() && input.trim() !== path) void choose()
          }}
        >
          <label className="ui-label" htmlFor={field}>
            已有目录的完整路径
          </label>
          <Input
            id={field}
            value={input}
            placeholder="~/Documents/我的项目"
            disabled={locked}
            spellCheck={false}
            onChange={(e) => {
              setDraft(e.target.value)
              setError('')
            }}
          />
          <p className="ui-help">本机网页版默认可选用户主目录下的普通文件夹。</p>
        </form>
      )}
      {path && (
        <div className="flex flex-col gap-related rounded-lg bg-surface-2 p-block">
          <div className="flex min-w-0 items-center gap-related">
            <Icon name="folder" size={16} />
            <span className="select-text break-all">{path}</span>
          </div>
          <div className="flex flex-wrap items-center gap-related">
            <p role="status" className="ui-help mr-auto">
              {current?.syncing || action === 'sync'
                ? '正在同步…'
                : current?.syncedAt
                  ? '上次同步 ' + stampTime(current.syncedAt)
                  : null}
            </p>
            {desktop && (
              <Button
                size="sm"
                variant="secondary"
                disabled={locked || !!current?.error}
                onClick={() =>
                  void run('open', async () => desktop?.openProjectDirectory(project.id))
                }
              >
                打开目录
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              disabled={locked}
              busy={action === 'sync'}
              onClick={() =>
                void run('sync', () => request<ProjectDirectory>(url + '/sync', json('POST')))
              }
            >
              立即同步
            </Button>
          </div>
        </div>
      )}
      {action === 'choose' && (
        <p role="status" className="ui-help">
          正在准备项目副本，关闭窗口后仍会继续。
        </p>
      )}
      {message && (
        <p role="alert" className="text-danger break-all">
          {message}
        </p>
      )}
      {location.error && (
        <Button
          variant="secondary"
          disabled={location.isFetching}
          onClick={() => void location.refetch()}
        >
          重试
        </Button>
      )}
    </ProjectDialog>
  )
}
