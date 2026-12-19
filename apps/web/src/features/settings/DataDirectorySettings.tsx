import type { DesktopBridge, DesktopDataDirectory } from '@plein/protocol'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Group } from './SettingsGroup'
import { Button } from '../../ui/Button'

export function DataDirectorySettings({ desktop }: { desktop: DesktopBridge }) {
  const location = useQuery({
    queryKey: ['desktop-data-directory'],
    queryFn: () => desktop.getDataDirectory(),
    retry: false,
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(operation: () => Promise<DesktopDataDirectory | void>) {
    setBusy(true)
    setError('')
    try {
      await operation()
      await location.refetch()
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const current = location.data
  return (
    <Group title="数据目录" hint="画布、素材、备份和平台密钥的存放位置">
      <div className="space-y-2">
        {current && <p className="text-sm break-all">{current.path}</p>}
        {current?.pending && (
          <p role="status" className="ui-note break-all">
            下次启动时会复制并校验全部数据，完成后使用 {current.pending}。原目录会保留。
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => void run(desktop.openDataDir)} variant="secondary">
            打开数据目录
          </Button>
          {current &&
            !current.fixedReason &&
            (current.pending ? (
              <>
                <Button
                  disabled={busy}
                  onClick={() => void run(desktop.restartForDataMigration)}
                  variant="primary"
                >
                  重启并迁移
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => void run(desktop.cancelDataMigration)}
                  variant="quiet"
                >
                  取消迁移
                </Button>
              </>
            ) : (
              <Button
                disabled={busy}
                onClick={() => void run(desktop.chooseDataDirectory)}
                variant="secondary"
              >
                更改数据目录…
              </Button>
            ))}
        </div>
        {current?.fixedReason && <p className="ui-note">{current.fixedReason}</p>}
        {(error || location.error) && (
          <p role="alert" className="text-sm text-danger">
            {error || location.error?.message}
          </p>
        )}
      </div>
    </Group>
  )
}
