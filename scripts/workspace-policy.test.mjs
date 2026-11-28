import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const workspaces = JSON.parse(
  execSync('pnpm -r list --depth -1 --json', { cwd: root, encoding: 'utf8' }),
)
const manifests = workspaces.map(({ path }) => {
  const file = join(path, 'package.json')
  return { ...JSON.parse(readFileSync(file, 'utf8')), path: relative(root, file) }
})
const workspaceNames = new Set(manifests.map((manifest) => manifest.name))

test('共享的外部依赖版本归 pnpm catalog 所有', () => {
  const users = new Map()
  for (const manifest of manifests) {
    const dependencies = {
      ...manifest.devDependencies,
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    }
    for (const [name, spec] of Object.entries(dependencies)) {
      if (workspaceNames.has(name)) continue
      const refs = users.get(name) ?? []
      refs.push({ path: manifest.path, spec })
      users.set(name, refs)
    }
  }
  for (const [name, refs] of users) {
    if (refs.length < 2) continue
    for (const { path, spec } of refs)
      assert.equal(spec, 'catalog:', `${path} 中的共享依赖 ${name} 应从 workspace catalog 读取版本`)
  }
})
