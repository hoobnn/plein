import { PresetCover } from '../presets/PresetCover'

/** 画风优先显示选用时的参考图，没有图片时用色样。 */
export function LookSwatch({
  tone,
  images,
}: {
  tone?: readonly string[]
  images?: readonly string[]
}) {
  if (images?.[0]) return <PresetCover id={images[0]} className="studio-look-swatch" />
  if (!tone) return null
  const [sky, hill, ground] = tone
  return (
    <svg aria-hidden viewBox="0 0 28 20" className="studio-look-swatch">
      <rect width="28" height="20" fill={sky} />
      <path d="M0 15 L8 7 L14 12 L20 5 L28 13 V20 H0 Z" fill={hill} />
      <rect y="15" width="28" height="5" fill={ground} />
    </svg>
  )
}
