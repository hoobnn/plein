import { attachSubjectImage } from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import type { Asset } from '@plein/protocol'
import { useState } from 'react'
import { downloadAll } from '../../canvas/grid'
import { loadAssetMeta } from '../../stores/assetMeta'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { useLibrary } from '../library/store'
import { useMediaLibrary } from '../media-library/store'
import { neighbor, previousEnding } from './clip'
import { shotSubjects, type StudioShot } from './model'
import type { Stage } from './store'

/** 镜头里现有素材的进出：换成自己的文件或以前的素材，把当前画面留作主体参考，或下载。 */
export function ShotMediaMenu({
  engine,
  shot,
  stage,
  shown,
  onUpload,
  onPick,
}: {
  engine: Engine
  shot: StudioShot
  stage: Stage
  /** 正在看的这一版 */
  shown?: string
  onUpload(): void
  onPick(asset: Asset): void
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const what = stage === 'image' ? '图片' : '视频'
  const cast = shotSubjects(engine, shot.shot).filter((item) => item.id)
  const close = () => setAnchor(null)
  const notify = useCanvas.getState().notify
  const keepAsReference = async (id: string, label: string) => {
    close()
    try {
      const asset = await loadAssetMeta(shown!)
      if (useCanvas.getState().engine !== engine || engine.doc.readOnly) return
      engine.doc.undo.stopCapturing()
      attachSubjectImage(engine.doc, id, { ...asset, name: `${label} · 镜头 ${shot.index}` })
      engine.doc.undo.stopCapturing()
      notify(`已设为「${label}」的主图，之后生成的画面以此为参考`, {
        label: '撤销',
        run: () => engine.undo(),
      })
    } catch (error) {
      notify((error as Error).message)
    }
  }
  const continuePrevious = async () => {
    close()
    try {
      const id = await previousEnding(engine, shot)
      const asset = id && (await loadAssetMeta(id))
      if (asset && useCanvas.getState().engine === engine) onPick(asset)
    } catch (error) {
      notify((error as Error).message)
    }
  }
  const download = async () => {
    close()
    const name = `镜头 ${shot.index} ${shot.title}`.replace(/[\\/:*?"<>|]/g, ' ')
    const result = await downloadAll(
      [{ assetId: shown!, name }],
      new AbortController().signal,
      () => {},
    )
    if (result.failed.length) notify('下载失败，请重试')
  }
  return (
    <>
      <Button
        variant="quiet"
        size="lg"
        iconOnly
        aria-label={shown ? '更多操作' : `使用已有${what}`}
        title={shown ? '更多操作' : `使用已有${what}`}
        aria-expanded={!!anchor}
        onClick={(event) => (anchor ? close() : setAnchor(event.currentTarget))}
      >
        <Icon name={shown ? 'more' : 'upload'} />
      </Button>
      <AnimatePresence>
        {anchor && (
          <Popover anchor={anchor} label="镜头素材" width={240} onClose={close}>
            <Button
              variant="menu"
              onClick={() => {
                close()
                onUpload()
              }}
            >
              <Icon name="upload" />
              上传{what}
            </Button>
            <Button
              variant="menu"
              onClick={() => {
                close()
                useMediaLibrary.getState().show({
                  projectId: useLibrary.getState().projectId ?? undefined,
                  pick: {
                    title: `为镜头 ${shot.index} 选择${what}`,
                    kind: stage,
                    onPick: ([asset]) => asset && onPick(asset),
                  },
                })
              }}
            >
              <Icon name={stage} />
              从素材选择
            </Button>
            {stage === 'image' && neighbor(engine, shot, -1)?.videoId && (
              <Button variant="menu" onClick={() => void continuePrevious()}>
                <Icon name="chevronLeft" />
                使用上一镜的结尾画面
              </Button>
            )}
            {shown && (
              <Button variant="menu" onClick={() => void download()}>
                <Icon name="download" />
                下载当前{what}
              </Button>
            )}
            {shown && stage === 'image' && cast.length > 0 && (
              <>
                <div className="ui-menu-label">设为主体参考图</div>
                {cast.map((item) => (
                  <Button
                    key={item.id}
                    variant="menu"
                    onClick={() => void keepAsReference(item.id!, item.label)}
                  >
                    <Icon name="character" />
                    <span className="truncate">{item.label}</span>
                  </Button>
                ))}
              </>
            )}
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}
