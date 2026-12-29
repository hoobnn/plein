import { openDoc } from '@plein/doc/testing'
import { expect, it } from 'vite-plus/test'
import { seedDemo } from './demo'

it.each([1000, 3000, 5000])('演示画布 %i 个元素中的视频与音频交替出现', (total) => {
  const doc = openDoc()
  try {
    seedDemo(doc, total)
    const elements = [...doc.elements()]
    const media = elements.filter((el) => el.kind === 'video' || el.kind === 'audio')
    expect(elements).toHaveLength(total)
    expect(media.length).toBeGreaterThan(1)
    expect(media.every((el, i) => el.kind === (i % 2 === 0 ? 'video' : 'audio'))).toBe(true)
  } finally {
    doc.destroy()
  }
})
