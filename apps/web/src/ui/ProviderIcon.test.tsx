import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vite-plus/test'
import { ProviderIcon, providerLogo } from './ProviderIcon'

it('接入的平台都有 logo，同厂商的平台共用，千问套餐用千问自己的', () => {
  for (const id of [
    'doubao/speech',
    'minimax/api',
    'deepseek/api',
    'openai/api',
    'plein/jimeng-canvas',
  ])
    expect(providerLogo(id), id).toBeDefined()
  expect(providerLogo('volc/ark')).toBeDefined()
  expect(providerLogo('volc/ark-plan')).toBe(providerLogo('volc/ark'))
  expect(providerLogo('aliyun/bailian')).toBeDefined()
  expect(providerLogo('aliyun/bailian-plan')).toBe(providerLogo('aliyun/bailian'))
  expect(providerLogo('aliyun/qwen-plan')).toBeDefined()
  expect(providerLogo('aliyun/qwen-plan')).not.toBe(providerLogo('aliyun/bailian'))
})

it('未知平台画字母块，不引用图片', () => {
  expect(providerLogo('acme/video')).toBeUndefined()
  const html = renderToStaticMarkup(<ProviderIcon provider="acme/video" />)
  expect(html).toContain('>V</span>')
  expect(html).not.toContain('<img')
})
