import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseSync, Visitor } from 'vite-plus'

const root = fileURLToPath(new URL('../', import.meta.url))
const workspaces = JSON.parse(
  execSync('pnpm -r list --depth -1 --json', { cwd: root, encoding: 'utf8' }),
)
const manifests = workspaces.map(({ path }) => {
  const file = join(path, 'package.json')
  return { ...JSON.parse(readFileSync(file, 'utf8')), path: relative(root, file), dir: path }
})
const byName = new Map(manifests.map((manifest) => [manifest.name, manifest]))
const byLocation = manifests.toSorted((a, b) => b.dir.length - a.dir.length)
function owner(path) {
  return byLocation.find(({ dir }) => path === dir || path.startsWith(dir + sep))
}

await test('共享的外部依赖版本归 pnpm catalog 所有', () => {
  const users = new Map()
  for (const manifest of manifests) {
    const dependencies = {
      ...manifest.devDependencies,
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    }
    for (const [name, spec] of Object.entries(dependencies)) {
      if (byName.has(name)) continue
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

await test('源码通过已声明的公开入口跨工作区访问', () => {
  const issues = new Set()
  const paths = execSync('git ls-files --cached --others --exclude-standard -z', {
    cwd: root,
    encoding: 'utf8',
  }).split('\0')
  for (const file of paths) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue
    const path = resolve(root, file)
    if (!existsSync(path)) continue
    const from = owner(path)
    const development =
      !relative(from.dir, path).startsWith('src' + sep) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
    function check(source) {
      const spec =
        source?.type === 'TemplateLiteral' && !source.expressions.length
          ? source.quasis[0].value.cooked
          : source?.value
      if (typeof spec !== 'string') return
      const report = (reason) => issues.add(`${file} → ${spec} · ${reason}`)
      if (spec.startsWith('.')) {
        const target = owner(resolve(dirname(path), spec))
        if (target !== from) report('跨工作区引用必须使用包入口')
        return
      }
      if (
        ['@plein/doc', '@plein/canvas-core', '@plein/flow'].includes(from.name) &&
        /^(react|react-dom)(\/|$)/.test(spec)
      )
        report('内核独立于 React')
      const name = spec
        .split('/')
        .slice(0, spec.startsWith('@') ? 2 : 1)
        .join('/')
      const target = byName.get(name)
      if (!target) return
      if (
        target !== from &&
        ![
          from.dependencies,
          from.devDependencies,
          from.peerDependencies,
          from.optionalDependencies,
        ].some((deps) => deps?.[name])
      )
        report('调用方缺少直接依赖声明')
      const entry = '.' + spec.slice(name.length)
      if (!target.exports?.[entry]) report('目标包未公开此入口')
      if (
        target !== from &&
        relative(root, target.dir).startsWith('apps' + sep) &&
        relative(root, from.dir)
      )
        report('应用只在仓库级集成入口装配')
      if (
        name === '@plein/providers' &&
        !development &&
        !['@plein/server', '@plein/providers'].includes(from.name)
      )
        report('平台适配器由服务端装配')
    }
    // Older test harnesses loaded a neighbour's node_modules through a file URL.
    // Only a module loader with a literal URL relative to this file is an import.
    function urlSource(node) {
      if (node?.type === 'MemberExpression' && node.property.name === 'href') node = node.object
      if (node?.type !== 'NewExpression' || node.callee.name !== 'URL') return
      const [source, base] = node.arguments
      if (
        base?.type === 'MemberExpression' &&
        base.property.name === 'url' &&
        base.object.type === 'MetaProperty' &&
        base.object.meta.name === 'import'
      )
        return source
    }
    const visitor = new Visitor({
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(urlSource(node.source) ?? node.source),
      TSExternalModuleReference: (node) => check(node.expression),
      TSImportType: (node) => check(node.source),
      CallExpression(node) {
        if (node.callee.type !== 'Identifier') return
        if (node.callee.name === 'require') check(node.arguments[0])
        if (node.callee.name === 'createRequire') check(urlSource(node.arguments[0]))
      },
    })
    const parsed = parseSync(file, readFileSync(path, 'utf8'))
    assert.equal(parsed.errors.length, 0, file)
    visitor.visit(parsed.program)
  }
  assert.equal(issues.size, 0, [...issues].join('\n'))
})
