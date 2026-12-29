import type { PresetTarget } from '../presets/catalog'
import { AnimatePresence } from '../../ui/motion'
import { SettingsDialog, type Section } from './Settings'

export function SettingsHost({
  open,
  initial,
  preset,
  onClose,
}: {
  open: boolean
  initial?: Section
  preset?: PresetTarget
  onClose(): void
}) {
  return (
    <AnimatePresence>
      {open && (
        <SettingsDialog
          key={
            preset ? preset.kind + (preset.template === undefined ? '-manage' : '-create') : initial
          }
          initial={initial}
          preset={preset}
          onClose={onClose}
        />
      )}
    </AnimatePresence>
  )
}
