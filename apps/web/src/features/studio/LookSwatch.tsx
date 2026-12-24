import { LOOKS } from './looks'

/** 画风的色样：同一个小场景换上这种画风的主要颜色。自己写的画风没有色样。 */
export function LookSwatch({ look }: { look: string }) {
  const tone = LOOKS.find((item) => item.value === look.trim())?.tone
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
