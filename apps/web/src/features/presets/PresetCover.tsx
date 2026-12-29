import { API } from '@plein/protocol'
import { useState } from 'react'
import { Icon } from '../../ui/icons'

/** 预设内首图做封面，作品上展示选用时的图。 */
export function PresetCover({ id, className = 'size-full' }: { id: string; className?: string }) {
  const [failed, setFailed] = useState<string>()
  if (failed === id) return <Icon name="image" size={16} />
  return (
    <img
      src={API.presetImage(id, true)}
      className={className + ' object-cover'}
      alt=""
      loading="lazy"
      draggable={false}
      onError={() => setFailed(id)}
    />
  )
}
