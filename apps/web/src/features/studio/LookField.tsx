import { useState } from 'react'
import { useCanvas } from '../../stores/canvas'
import { Button } from '../../ui/Button'
import { promptDialog } from '../../ui/Dialog'
import { Icon } from '../../ui/icons'
import { AnimatePresence } from '../../ui/motion'
import { Popover } from '../../ui/Popover'
import { useLibrary } from '../library/store'
import { Field } from './Field'
import { useSavedItems } from './SavedSubjects'
import { LOOK_GROUPS, lookLabel, LOOKS } from './looks'

/** 画风：从预设中选择，或直接改写描述。 */
export function LookField({
  value,
  readOnly,
  onChange,
}: {
  value: string
  readOnly: boolean
  onChange(value: string): void
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const { items, projectId } = useSavedItems()
  const mine = items.filter((item) => item.kind === 'style' && item.description.trim())
  const text = value.trim()
  const savable = !!text && !lookLabel(text) && !mine.some((item) => item.description === text)
  const save = async () => {
    setAnchor(null)
    const name = await promptDialog({
      title: '保存画风',
      message: '保存后可在其他画布和项目中选用。',
      placeholder: '画风名称',
      maxLength: 40,
      confirmLabel: '保存',
    })
    if (!name?.trim()) return
    try {
      await useLibrary
        .getState()
        .create({ kind: 'style', name: name.trim(), description: text, projectId })
    } catch (error) {
      useCanvas.getState().notify((error as Error).message)
    }
  }
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="studio-label mb-0">画风</span>
        {!readOnly && (
          <Button
            variant="quiet"
            size="sm"
            aria-label="选择画风"
            aria-expanded={!!anchor}
            onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
          >
            {lookLabel(value) ??
              mine.find((item) => item.description === text)?.name ??
              (text ? '自定义' : '选择')}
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
        placeholder="例如：岭南水彩手绘，薄雾透亮，留纸纹"
        onCommit={onChange}
      />
      <AnimatePresence>
        {anchor && (
          <Popover
            anchor={anchor}
            placement="below"
            label="画风预设"
            width={320}
            onClose={() => setAnchor(null)}
          >
            <div className="ui-scrollbar max-h-96 overflow-y-auto p-2">
              {(mine.length > 0 || savable) && (
                <section className="pb-3">
                  <h4 className="studio-label">我的画风</h4>
                  <div className="grid grid-cols-3 gap-1">
                    {mine.map((item) => (
                      <Button
                        key={item.id}
                        variant="quiet"
                        size="sm"
                        title={item.description}
                        aria-pressed={item.description === text}
                        onClick={() => {
                          onChange(item.description)
                          setAnchor(null)
                        }}
                      >
                        <span className="truncate">{item.name}</span>
                      </Button>
                    ))}
                  </div>
                  {savable && (
                    <Button variant="quiet" size="sm" onClick={() => void save()}>
                      <Icon name="plus" size={14} />
                      保存当前画风
                    </Button>
                  )}
                </section>
              )}
              {LOOK_GROUPS.map((group) => (
                <section key={group} className="pb-3">
                  <h4 className="studio-label">{group}</h4>
                  <div className="grid grid-cols-3 gap-1">
                    {LOOKS.filter((look) => look.group === group).map((look) => (
                      <Button
                        key={look.label}
                        variant="quiet"
                        size="sm"
                        title={look.value}
                        aria-pressed={look.value === value.trim()}
                        onClick={() => {
                          onChange(look.value)
                          setAnchor(null)
                        }}
                      >
                        {look.label}
                      </Button>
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
