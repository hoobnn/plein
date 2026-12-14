import { describe, expect, it } from 'vite-plus/test'
import { classifyError } from './error-codes'

describe('classifyError', () => {
  it('maps paging scope changes to stale', () => {
    expect(classifyError('canvas_changed: 这一范围的元素有增删，请重新读取第一页')).toBe('stale')
  })
})
