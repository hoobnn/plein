import { expect, it } from 'vite-plus/test'
import { parseScript } from './parse'

it('按源行定位顶层分场，保留重复的标题与 Setext 标题，跳过引用和代码示例', () => {
  const source = [
    '雨天',
    '===',
    '',
    '## **车站** [清晨](#后记)',
    '### `特写`',
    '',
    '> ## 判断',
    '',
    '```md',
    '## 说明',
    '```',
    '',
    '车站 清晨',
    '---',
  ].join('\r\n')
  const { headings, scenes, title, html } = parseScript(source)
  expect(title).toBe('雨天')
  expect(scenes).toBe(2)
  expect(headings.map(({ line, level, title, anchor }) => [line, level, title, anchor])).toEqual([
    [1, 1, '雨天', '雨天'],
    [4, 2, '车站 清晨', '车站-清晨'],
    [5, 3, '特写', '特写'],
    [13, 2, '车站 清晨', '车站-清晨-1'],
  ])
  expect(html).toContain('data-script-line="13"')
})

it('安全呈现任务、脚注、表格、删除线与链接，不解释行内代码和转义任务', () => {
  const { html } = parseScript(
    [
      '- [x] ~~已拍~~',
      '- [ ] 试音[^a]',
      '- `[ ]` 文字',
      '- \\[ ] 文字',
      '',
      '[^a]: 角色 **甲**',
      '',
      '| 角色 |',
      '| --- |',
      '| 乙 |',
      '',
      '[转场][link]',
      '',
      '[link]: https://example.org',
      '',
      '<script>alert(1)</script>',
      '[点击](javascript:alert(1))',
    ].join('\n'),
  )
  expect(html.match(/type="checkbox"/g)).toHaveLength(2)
  expect(html.match(/checked="checked"/g)).toHaveLength(1)
  for (const part of [
    '<s>已拍</s>',
    'class="footnotes"',
    '<strong>甲</strong>',
    '<td>乙</td>',
    'href="https://example.org"',
    '&lt;script&gt;',
  ])
    expect(html).toContain(part)
  expect(html).not.toMatch(/<script|href="javascript:/)
})
