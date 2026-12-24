import type { VoiceRef } from '@plein/nodes'
import { useCatalog } from '../../stores/catalog'
import { voicePresets } from '../../ui/VoicePicker'
import { useVoices } from '../library/voices'

/** 音色的名字：先认「我的音色」，再认平台预置；认不出时写「自定义音色」，不把内部 ID 摆到界面上 */
export function VoiceName({ voice }: { voice: VoiceRef }) {
  const catalog = useCatalog((s) => s.catalog)
  const voices = useVoices()
  if (!voice.voiceId) return '默认音色'
  const mine = voices.data?.find(
    (v) => v.voiceId === voice.voiceId && (!voice.provider || v.provider === voice.provider),
  )
  const preset = voicePresets(catalog).find(
    (v) => v.id === voice.voiceId && (!voice.provider || v.provider === voice.provider),
  )
  return <span title={voice.voiceId}>{mine?.name ?? preset?.label ?? '自定义音色'}</span>
}
