/**
 * 重命名同步 @ 引用。用合成文档对照没有引用和稀疏引用的耗时。
 * pnpm --filter @plein/server exec vp test run --config bench/vite.config.ts rename.measure --maxWorkers=1 --reporter=verbose --silent=false
 */
import { renameElement } from '@plein/capabilities'
import { createDoc, createElements, type NewElement } from '@plein/doc'
import { expect, it } from 'vite-plus/test'

it.each([false, true])('改名耗时，稀疏引用 %s', (sparse) => {
  for (const count of [500, 1000, 2000, 4000]) {
    const doc = createDoc(undefined, { schedule: () => {} })
    try {
      const half = count / 2
      const assets = Array.from({ length: half }, (_, i): NewElement => ({
        kind: 'image',
        name: '素材' + i,
        assetId: 'a'.repeat(64),
        x: i * 200,
        y: 0,
        w: 200,
        h: 180,
      }))
      const nodes = Array.from({ length: half }, (_, i): NewElement => ({
        kind: 'node',
        nodeType: 'plein/image',
        params: {
          prompt: sparse && i % 20 === 0 ? '@素材0 画面' + i : '画面' + i,
          negativePrompt: '柔焦',
        },
        x: i * 200,
        y: 250,
        w: 200,
        h: 170,
      }))
      const [id] = createElements(doc, [...assets, ...nodes])
      const times: number[] = []
      for (let run = 0; run < 6; run++) {
        const start = performance.now()
        const result = renameElement(doc, id!, '主角' + run)
        // 首轮暖机。只断言同步结果，避免设备性能影响正确性判断。
        if (run) times.push(performance.now() - start)
        expect(result.references).toBe(sparse ? Math.ceil(half / 20) : 0)
      }
      const median = times.sort((a, b) => a - b)[2]!
      console.log({ count, sparse, medianMs: Number(median.toFixed(2)) })
    } finally {
      doc.destroy()
    }
  }
})
