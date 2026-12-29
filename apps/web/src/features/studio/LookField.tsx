import { samePresetImages } from '@plein/nodes'
import { useState } from 'react'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { Field } from './Field'
import { managePresets } from '../presets/catalog'
import { PresetCover } from '../presets/PresetCover'
import { LOOK_GROUPS, useLooks } from './looks'
import { LookSwatch } from './LookSwatch'

/** 独立的画风预设。手改描述可保留已选图片，清空画风时一并清空。 */
export function LookField({
  value,
  images,
  readOnly,
  onChange,
}: {
  value: string
  images?: string[]
  readOnly: boolean
  onChange(value: string, images?: string[]): void
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const text = value.trim()
  const looks = useLooks()
  const selected = looks.find(
    (look) => look.value === text && samePresetImages(look.images, images),
  )
  const manage = (template?: string) => {
    setAnchor(null)
    managePresets('style', template, template ? images : undefined)
  }
  const savable = !!text && !selected
  const pick = (look: string, refs?: string[]) => {
    onChange(look, refs)
    setAnchor(null)
  }
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="studio-label mb-0 flex-none">画风</span>
        {!readOnly && (
          <Button
            variant="quiet"
            size="sm"
            className="min-w-0"
            aria-label="选择画风"
            aria-expanded={!!anchor}
            onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
          >
            <LookSwatch tone={selected?.tone} images={images} />
            <span className="truncate">{selected?.label ?? (text ? '自定义' : '自动')}</span>
            <Icon name="chevronDown" size={14} />
          </Button>
        )}
      </div>
      <Field
        label="画风描述"
        hideLabel
        value={value}
        rows={2}
        readOnly={readOnly}
        placeholder="自动：由剧本内容决定。也可以填写，例如：岭南水彩手绘，薄雾透亮"
        onCommit={(next) => onChange(next, next.trim() ? images : undefined)}
      />
      {!!images?.length && (
        <div
          className="mt-related flex flex-wrap items-center gap-tight"
          role="group"
          aria-label="当前画风参考图"
        >
          {images.map((image) => (
            <PresetCover key={image} id={image} className="size-10 rounded-md" />
          ))}
          {!readOnly && (
            <Button
              variant="quiet"
              size="xs"
              title="仅移除这部作品的画风参考图"
              onClick={() => onChange(value)}
            >
              仅用文字
            </Button>
          )}
        </div>
      )}
      <AnimatePresence>
        {anchor && (
          <Popover
            anchor={anchor}
            placement="below"
            label="画风预设"
            width={400}
            onClose={() => setAnchor(null)}
          >
            <div className="p-2">
              <div className="mb-2 flex flex-wrap items-center gap-tight">
                <Button variant="secondary" size="sm" onClick={() => manage(savable ? text : '')}>
                  <Icon name="plus" size={14} />
                  {savable ? '存为画风预设' : '新建画风'}
                </Button>
                <Button variant="quiet" size="sm" onClick={() => manage()}>
                  管理画风
                </Button>
                {text && (
                  <Button variant="quiet" size="sm" onClick={() => pick('')}>
                    恢复自动
                  </Button>
                )}
              </div>
              {LOOK_GROUPS.filter((group) => looks.some((p) => p.group === group)).map((group) => (
                <section key={group} className="pb-3">
                  <h4 className="studio-label">{group}</h4>
                  <div className="grid grid-cols-2 gap-1">
                    {looks
                      .filter((look) => look.group === group)
                      .map((look) => (
                        <button
                          key={look.id}
                          type="button"
                          className="studio-look"
                          title={look.value}
                          aria-pressed={selected?.id === look.id}
                          onClick={() => pick(look.value, look.images)}
                        >
                          <LookSwatch tone={look.tone} images={look.images} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm">{look.label}</span>
                            <span className="block truncate text-xs text-ink-subtle">
                              {look.value}
                            </span>
                          </span>
                        </button>
                      ))}
                  </div>
                </section>
              ))}
            </div>
          </Popover>
        )}
      </AnimatePresence>
    </div>
  )
}
