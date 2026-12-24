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
import { LookSwatch } from './LookSwatch'

/** 名称下面直接写出描述，不用逐个悬停才知道区别 */
function LookOption({
  label,
  value,
  selected,
  onPick,
}: {
  label: string
  value: string
  selected: boolean
  onPick(value: string): void
}) {
  return (
    <button
      type="button"
      className="studio-look"
      title={value}
      aria-pressed={selected}
      onClick={() => onPick(value)}
    >
      <LookSwatch look={value} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{label}</span>
        <span className="block truncate text-xs text-ink-subtle">{value}</span>
      </span>
    </button>
  )
}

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
  const pick = (look: string) => {
    onChange(look)
    setAnchor(null)
  }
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
            <LookSwatch look={text} />
            {lookLabel(value) ??
              mine.find((item) => item.description === text)?.name ??
              (text ? '自定义' : '自动')}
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
        onCommit={onChange}
      />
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
              {text && (
                <Button variant="quiet" size="sm" className="mb-2" onClick={() => pick('')}>
                  恢复自动
                </Button>
              )}
              {(mine.length > 0 || savable) && (
                <section className="pb-3">
                  <h4 className="studio-label">我的画风</h4>
                  <div className="grid grid-cols-2 gap-1">
                    {mine.map((item) => (
                      <LookOption
                        key={item.id}
                        label={item.name}
                        value={item.description}
                        selected={item.description === text}
                        onPick={pick}
                      />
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
                  <div className="grid grid-cols-2 gap-1">
                    {LOOKS.filter((look) => look.group === group).map((look) => (
                      <LookOption
                        key={look.label}
                        label={look.label}
                        value={look.value}
                        selected={look.value === text}
                        onPick={pick}
                      />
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
