import MarkdownIt, { type Token } from 'markdown-it'
import footnote from 'markdown-it-footnote'
import { markdownRenderer } from '../../canvas/markdown'

const markdown = markdownRenderer().use(footnote)

export interface Heading {
  line: number
  level: number
  title: string
  anchor: string
}

function plainText(tokens: Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === 'softbreak' || token.type === 'hardbreak') return ' '
      if (token.type === 'image' && token.children) return plainText(token.children)
      return token.content
    })
    .join('')
    .trim()
}

/** 只识别列表项开头的任务标记，保留转义、行内代码和普通段落里的方括号。 */
function taskItem(item: Token, inline: Token) {
  const first = inline.children?.[0]
  const mark = /^\[([xX ])\](?:[ \t]+|$)/.exec(inline.content)
  if (!mark || first?.type !== 'text' || !first.content.startsWith(mark[0])) return
  const box = new MarkdownIt.Token('task_checkbox', 'input', 0)
  box.attrSet('type', 'checkbox')
  box.attrSet('disabled', 'disabled')
  if (mark[1] !== ' ') box.attrSet('checked', 'checked')
  first.content = first.content.slice(mark[0].length)
  item.attrJoin('class', 'script-task')
  inline.children!.unshift(box)
}

/** 大纲、场次与预览共用一次语法解析。引用或围栏里的标题不切分正文。 */
export function parseScript(text: string) {
  const env = {}
  const tokens = markdown.parse(text, env)
  const headings: Heading[] = []
  const anchors = new Set<string>()
  let scenes = 0
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'list_item_open' && tokens[index + 1]?.type === 'paragraph_open') {
      const inline = tokens[index + 2]
      if (inline?.type === 'inline') taskItem(token, inline)
    }
    if (token.type !== 'heading_open' || token.level !== 0 || !token.map) continue
    const title = plainText(tokens[index + 1]?.children ?? []) || '无标题'
    const line = token.map[0] + 1
    const level = Number(token.tag.slice(1))
    const slug =
      title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
        .replace(/\s+/g, '-') || 'section'
    let anchor = slug
    for (let n = 1; anchors.has(anchor); n++) anchor = `${slug}-${n}`
    anchors.add(anchor)
    token.attrSet('data-script-line', String(line))
    token.attrSet('data-script-anchor', anchor)
    headings.push({ line, level, title, anchor })
    if (level === 2) scenes++
  }
  let characters = 0
  for (const char of text) if (!/\s/u.test(char)) characters++
  return {
    characters,
    headings,
    scenes,
    title: headings.find((h) => h.level === 1)?.title,
    html: markdown.renderer.render(tokens, markdown.options, env),
  }
}
