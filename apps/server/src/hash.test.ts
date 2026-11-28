import { expect, it } from 'vite-plus/test'
import { canonicalHash, sha256 } from './hash'

it('保留文件字节、UTF-8 文本和稳定 JSON 的持久化摘要', () => {
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  expect(sha256('abc')).toBe(abc)
  expect(sha256(Uint8Array.of(97, 98, 99))).toBe(abc)
  expect(canonicalHash({ b: 2, a: [undefined, '天'], omit: undefined })).toBe(
    '05cba98ab1509bc3e8c05fd65dbe860dc0875a240c4e897ded3c294ec223b1fe',
  )
})
