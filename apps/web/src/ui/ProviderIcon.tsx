import bailianLogo from './provider-icons/bailian.svg'
import deepseekLogo from './provider-icons/deepseek.svg'
import doubaoLogo from './provider-icons/doubao.svg'
import jimengLogo from './provider-icons/jimeng.svg'
import minimaxLogo from './provider-icons/minimax.svg'
import openaiLogo from './provider-icons/openai.svg'
import qwenLogo from './provider-icons/qwen.svg'
import volcengineLogo from './provider-icons/volcengine.svg'

/**
 * 平台图标：接入的平台用官方彩色 logo，统一放在白色圆角底上（明暗主题都能看清深色 logo）；
 * 没有 logo 的平台画彩色字母块，按 id 哈希取色。商标素材只在本目录，MIT 许可见其 LICENSE。
 */
const LOGOS: Record<string, string> = {
  'aliyun/qwen-plan': qwenLogo,
  'plein/jimeng-canvas': jimengLogo,
  'plein/jimeng-novel': jimengLogo,
}

/** 同厂商的平台共用厂商 logo（如方舟与方舟 Agent Plan） */
const VENDOR_LOGOS: Record<string, string> = {
  volc: volcengineLogo,
  aliyun: bailianLogo,
  doubao: doubaoLogo,
  minimax: minimaxLogo,
  deepseek: deepseekLogo,
  openai: openaiLogo,
}

export const providerLogo = (provider: string): string | undefined =>
  LOGOS[provider] ?? VENDOR_LOGOS[provider.split('/')[0] ?? '']

/** 未知平台：按 id 哈希取一个稳定的颜色，同一个平台每次渲染都一致 */
const FALLBACK_COLORS = [
  '#64748B',
  '#0EA5E9',
  '#8B5CF6',
  '#D946EF',
  '#F59E0B',
  '#10B981',
  '#EF4444',
  '#6366F1',
]

/** 没有 logo 的平台：同一个 id 每次渲染的颜色和字母都一致 */
function providerGlyph(provider: string) {
  if (provider === 'plein/mock') return { color: '#9CA3AF', glyph: 'M' }
  let hash = 0
  for (let i = 0; i < provider.length; i++) hash = (hash * 31 + provider.charCodeAt(i)) >>> 0
  const tail = provider.split('/').at(-1) ?? provider
  return {
    color: FALLBACK_COLORS[hash % FALLBACK_COLORS.length]!,
    glyph: (tail.match(/[a-z0-9]/i)?.[0] ?? '·').toUpperCase(),
  }
}

/** 平台图标用于设置卡片、模型选择的分组标题和音色列表的平台前缀 */
export function ProviderIcon({ provider, size = 16 }: { provider: string; size?: number }) {
  const logo = providerLogo(provider)
  if (logo) {
    // 小尺寸少留白，保证 logo 细节可辨
    const logoSize = Math.round(size * (size < 20 ? 0.75 : 0.68))
    return (
      <span
        aria-hidden="true"
        className="inline-flex flex-none items-center justify-center"
        data-provider-icon={provider}
        style={{
          width: size,
          height: size,
          borderRadius: '25%',
          background: '#fff',
          boxShadow: 'inset 0 0 0 1px rgb(0 0 0 / 10%)',
        }}
      >
        <img src={logo} alt="" draggable={false} style={{ width: logoSize, height: logoSize }} />
      </span>
    )
  }
  const { color, glyph } = providerGlyph(provider)
  // 用 span 而不是 svg：svg 在设置页的平台行和下拉框里会被压到 12px
  return (
    <span
      aria-hidden="true"
      className="inline-flex flex-none items-center justify-center font-semibold text-white"
      data-provider-icon={provider}
      style={{
        width: size,
        height: size,
        borderRadius: '25%',
        background: color,
        fontSize: Math.round(size * 0.55),
        lineHeight: 1,
      }}
    >
      {glyph}
    </span>
  )
}
