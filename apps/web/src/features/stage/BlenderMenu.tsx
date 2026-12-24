import { Menu } from '@base-ui/react/menu'
import { Icon } from '../../ui/icons'
import { useDialogMenu } from '../../ui/useDialogMenu'

/** Blender 交换：导出场景、导入渲染、下载插件 */
export function BlenderMenu({
  importing,
  canImport,
  onExport,
  onImport,
}: {
  importing: boolean
  canImport: boolean
  onExport(): void
  onImport(): void
}) {
  const menu = useDialogMenu()
  return (
    <Menu.Root modal={false} open={menu.open} onOpenChange={menu.onOpenChange}>
      <Menu.Trigger
        {...menu.triggerProps}
        title="与 Blender 交换场景和渲染"
        className="ui-btn ui-btn-secondary"
      >
        {importing ? '导入中…' : 'Blender'}
        <Icon name="chevronDown" size={14} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="z-70"
        >
          <Menu.Popup
            aria-label="Blender"
            className="ui-menu pointer-events-auto w-56 outline-none"
          >
            <Menu.Item
              className="ui-menu-item"
              title="导出当前构图和预演关键帧，使用 Plein Blender 插件导入"
              onClick={onExport}
            >
              导出到 Blender
            </Menu.Item>
            <Menu.Item
              className="ui-menu-item"
              title="将 Blender 导出的图片或视频添加到画布"
              disabled={!canImport}
              onClick={onImport}
            >
              导入 Blender 渲染
            </Menu.Item>
            <Menu.Item
              className="ui-menu-item"
              title="下载后在 Blender 的插件设置中安装"
              render={<a href="/plein_blender_bridge.py" download="plein_blender_bridge.py" />}
            >
              下载 Blender 插件
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
