import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DOMParser } from 'linkedom'
import { expect, it } from 'vite-plus/test'
import { builtinProviders } from './plugins/builtin-providers'

const read = (name: string) => readFileSync(resolve(import.meta.dirname, '../../..', name), 'utf8')
const llms = read('site/llms.txt')
const languages = [
  { page: 'site/index.html', readme: 'README.md', docker: 'docker-自部署' },
  { page: 'site/en/index.html', readme: 'README.en.md', docker: 'self-host-with-docker' },
]
const englishNames = new Map([
  ['volc/ark', 'Volcengine Ark'],
  ['doubao/speech', 'Doubao Speech'],
  ['aliyun/bailian', 'Alibaba Cloud Model Studio'],
])
// 与 README 的按量平台表对齐，独立套餐和依赖本机 CLI 的外部画布另有说明。
const platforms = builtinProviders(false)
  .flatMap((plugin) => plugin.providers)
  .filter((provider) => !provider.id.endsWith('-plan') && !provider.id.startsWith('plein/jimeng-'))

type Question = { name: string; acceptedAnswer: { text: string } }
type Graph = { '@type': string; mainEntity?: Question[]; featureList?: string[] }

it.each(languages)('$page 的可见问答、结构化数据及平台目录一致', ({ page, readme }) => {
  const document = new DOMParser().parseFromString(read(page), 'text/html')
  const source = document.querySelector('script[type="application/ld+json"]')!.textContent!
  const graph: Graph[] = JSON.parse(source)['@graph']
  const faq = graph.find((node) => node['@type'] === 'FAQPage')!.mainEntity!
  const features = graph.find((node) => node['@type'] === 'SoftwareApplication')!.featureList!
  const visible = [...document.querySelectorAll('.faq h3')].map((title) => ({
    question: title.textContent,
    answer: title.nextElementSibling!.textContent!.replace(/\s+/g, ' ').trim(),
  }))
  expect(visible).toEqual(
    faq.map(({ name, acceptedAnswer }) => ({ question: name, answer: acceptedAnswer.text })),
  )
  const models = visible.find((entry) => entry.answer.includes('MiniMax'))!.answer
  const intro = document.querySelector('.platforms')!.textContent!.replace(/\s+/g, ' ')
  const summary = llms.split('\n').find((line) => line.startsWith('- Model platforms:'))!
  const table = read(readme)
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .join('\n')
  for (const provider of platforms) {
    const name =
      page === 'site/index.html'
        ? provider.title
        : (englishNames.get(provider.id) ?? provider.title)
    for (const text of [models, intro, features.join(' '), summary, table])
      expect(text).toContain(name)
    if (!provider.models.some((m) => !m.deprecated && m.capabilities.includes('audio.music'))) {
      for (const text of [models, summary]) {
        const capabilities = text.split(name)[1]!.split(/[)）]/)[0]
        expect(capabilities).not.toMatch(/music|音乐/i)
      }
    }
  }
})

it.each(languages)(
  '$page 的 Docker 指南、安装目标与手动备份条件一致',
  ({ page, readme, docker }) => {
    const document = new DOMParser().parseFromString(read(page), 'text/html')
    const guide = read(readme)
    const link = document.querySelector('.cmd')!.parentElement!.querySelector('a')!
    expect(link.getAttribute('href')).toBe(
      `https://github.com/hoobnn/plein/blob/main/${readme}#${docker}`,
    )
    expect(guide).toContain('](#' + docker + ')')
    expect(guide).toMatch(/Windows[^\n]*Docker/)
    expect(guide).not.toMatch(/Windows[^\n]*dist:desktop/)
    expect(guide).toMatch(/dist:desktop`[^\n]*macOS/)
    expect(JSON.parse(read('package.json')).scripts['dist:desktop']).toContain('dist:mac')
    expect(JSON.parse(read('apps/desktop/package.json')).scripts['dist:mac']).toContain('--mac')
    expect(read('compose.yaml')).toContain('127.0.0.1:8787:8787')
    const instructions = link.parentElement!.textContent!.replace(/\s+/g, ' ')
    expect(instructions).toContain('localhost:8787')
    expect(instructions).toMatch(/运行 Docker 的电脑上|on the machine running Docker/i)
    const content = document.querySelector('.faq')!.textContent!.replace(/\s+/g, ' ')
    for (const text of [content, llms, guide]) {
      expect(text).toMatch(/运行 Docker 的电脑上|on the machine running Docker/i)
      expect(text).toMatch(
        /停止服务.{0,20}整个数据目录|stop the service.{0,40}entire data directory/i,
      )
    }
  },
)
