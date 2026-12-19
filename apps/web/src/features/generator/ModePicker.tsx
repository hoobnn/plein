import { VIDEO_MODE_LABELS, VIDEO_MODES, type VideoMode } from '@plein/nodes'
import { Button } from '../../ui/Button'
import { AnimatePresence } from '../../ui/motion'
import { useState } from 'react'
import { Icon, type IconName } from '../../ui/icons'
import { Popover } from '../../ui/Popover'

const MODES: Record<VideoMode, { icon: IconName; hint: string }> = {
  text: { icon: 'text', hint: '只用提示词，不使用连入的图片' },
  image: { icon: 'imageToVideo', hint: '连入 1 张图作首帧' },
  lastFrame: { icon: 'frames', hint: '连入 1 张图作尾帧，生成以该画面结束的视频' },
  frames: { icon: 'frames', hint: '连入 2 张图，上面的作首帧、下面的作尾帧' },
  reference: { icon: 'references', hint: '使用连入的图片、视频与音频，按所选模型能力校验' },
}

/** 视频生成模式：由用户指定，连入的图片按模式使用 */
export function ModePicker({
  value,
  images,
  videos = 0,
  audios = 0,
  allowedModes,
  onChange,
}: {
  value: VideoMode
  /** 已连入的图片数，用来提示每种模式还差什么 */
  images: number
  videos?: number
  audios?: number
  allowedModes?: readonly VideoMode[]
  onChange(v: VideoMode): void
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const current = MODES[value] ?? MODES.text
  return (
    <>
      <Button
        aria-label="生成模式"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        className="plein-generator-mode ui-btn-menu min-w-0"
      >
        <Icon name={current.icon} />
        <span className="text-sm whitespace-nowrap">
          {VIDEO_MODE_LABELS[value] ?? VIDEO_MODE_LABELS.text}
        </span>
        <Icon name="chevronDown" size={14} />
      </Button>
      <AnimatePresence>
        {anchor && (
          <Popover anchor={anchor} onClose={() => setAnchor(null)} label="视频生成模式" width={280}>
            <p className="ui-section-title px-2 pt-1 pb-2">视频生成模式</p>
            <div role="listbox" aria-label="视频生成模式" className="flex flex-col gap-tight">
              {VIDEO_MODES.map((m) => (
                <Button
                  key={m}
                  role="option"
                  aria-selected={m === value}
                  disabled={allowedModes !== undefined && !allowedModes.includes(m)}
                  onClick={() => {
                    onChange(m)
                    setAnchor(null)
                  }}
                  variant="menu"
                  className="items-start"
                >
                  <Icon name={MODES[m].icon} />
                  <span className="ui-menu-text">
                    <span className="truncate">{VIDEO_MODE_LABELS[m]}</span>
                    <span className="ui-menu-desc">
                      {allowedModes !== undefined && !allowedModes.includes(m)
                        ? '当前模型不支持'
                        : MODES[m].hint}
                      {m === 'reference'
                        ? `（${images} 张图、${videos} 段视频、${audios} 段音频）`
                        : m !== 'text' && `（已连 ${images} 张）`}
                    </span>
                  </span>
                  {m === value && <Icon name="check" size={14} />}
                </Button>
              ))}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </>
  )
}
