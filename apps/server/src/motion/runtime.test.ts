import { describe, expect, it } from 'vite-plus/test'
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { GSAP_VERSION, FONT_VERSION, HYPERFRAMES_VERSION, motionRuntimeAssets } from './runtime'

describe('motion packaged font contract', () => {
  it('preserves Chinese unicode subsets and both weights while referencing only staged WOFF2', async () => {
    const assets = await motionRuntimeAssets()
    expect(assets.fontCss).toContain('unicode-range:')
    expect(assets.fontCss).toContain('font-weight: 400')
    expect(assets.fontCss).toContain('font-weight: 700')
    const fonts = assets.files.filter((file) => file.path.startsWith('fonts/'))
    expect(fonts.length).toBeGreaterThan(100)
    expect(fonts.every((file) => file.path.endsWith('.woff2'))).toBe(true)
    expect(assets.fontCss).not.toMatch(/\.woff[)'"\s]/)
    expect(assets.fontCss).not.toMatch(/https?:|@import|data:/)
    const referenced = [...assets.fontCss.matchAll(/url\("\.\/([^"\s]+)"\)/g)].map(
      (match) => `fonts/${match[1]}`,
    )
    expect(new Set(referenced)).toEqual(new Set(fonts.map((file) => file.path)))
  })
})

// Cache identities and archived source locks must describe the versions actually shipped.
it('keeps renderer versions aligned with server and web dependency pins', () => {
  const catalog = JSON.parse(
    execSync('pnpm config get catalog --json', {
      cwd: new URL('../../../../', import.meta.url),
      encoding: 'utf8',
    }),
  ) as Record<string, string>
  function expectPin(app: 'server' | 'web', name: string, version: string) {
    const root = new URL(`../../../${app}/`, import.meta.url)
    const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
    const spec = manifest.dependencies[name]
    expect(spec === 'catalog:' ? catalog[name] : spec).toBe(version)
    const installed = JSON.parse(
      readFileSync(new URL(`node_modules/${name}/package.json`, root), 'utf8'),
    )
    expect(installed.version).toBe(version)
  }
  expectPin('server', '@hyperframes/producer', HYPERFRAMES_VERSION)
  for (const app of ['server', 'web'] as const) {
    expectPin(app, '@hyperframes/sdk', HYPERFRAMES_VERSION)
    expectPin(app, '@hyperframes/player', HYPERFRAMES_VERSION)
  }
  expectPin('server', 'gsap', GSAP_VERSION)
  expectPin('server', '@fontsource/noto-sans-sc', FONT_VERSION)
})
