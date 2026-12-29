import { expect, test } from 'vite-plus/test'
import type { CanvasElement, Edge } from '@plein/doc'
import { demoContentHash, fixtureContentHash } from './fixtures'
import {
  assertCompletePerfReport,
  comparePerfReports,
  EXPECTED_METRIC_KEYS,
  PERF_FORMAT_VERSION,
  type PerfReport,
} from './report'

const PAN = '平移.jsMs'
const OPEN = 'cold.firstVisiblePreviewMs'

function report(): PerfReport {
  const metrics = Object.fromEntries(
    EXPECTED_METRIC_KEYS.map((key) => [key, key.endsWith('.jsMs') ? 1 : 200]),
  )
  return {
    formatVersion: PERF_FORMAT_VERSION,
    status: 'complete',
    buildFingerprint: 'a'.repeat(64),
    sourceCommit: 'fixture',
    sourceDirty: false,
    measuredAt: '2026-01-01T00:00:00Z',
    environment: {
      runtime: 'node test',
      platform: 'test/test',
      browserVersion: 'test',
      browserKind: 'headless-shell',
      renderer: 'SwiftShader',
      renderMode: 'software',
      viewport: { width: 1440, height: 900 },
    },
    fixture: {
      version: 3,
      elements: 1000,
      imageAssets: 32,
      videoAssets: 1,
      audioAssets: 1,
      serializedBytes: 1234,
      contentHash: 'b'.repeat(64),
      demoContentHash: 'c'.repeat(64),
      sessionIterations: 12,
    },
    rounds: 3,
    metrics,
    samples: Object.fromEntries(
      Object.entries(metrics).map(([key, value]) => [key, [value + 0.25, value - 0.25, value]]),
    ),
    details: {
      runningCards: Array.from({ length: 3 }, () => ({
        visible: 20,
        mounted: 20,
        onScreen: 20,
        connected: 17,
        flowUpdated: true,
      })),
    },
  }
}

function setMeasurement(value: PerfReport, key: string, measurement: number) {
  value.metrics[key] = measurement
  value.samples[key] = [measurement + 0.25, measurement - 0.25, measurement]
}

test('requires both relative and absolute slowdown, then identifies genuine regressions', () => {
  const baseline = report()
  const current = report()
  setMeasurement(current, OPEN, 300)
  setMeasurement(current, PAN, 2)
  expect(comparePerfReports(current, baseline)).toEqual([])
  setMeasurement(current, OPEN, 401)
  setMeasurement(current, PAN, 4)
  expect(comparePerfReports(current, baseline)).toEqual([
    { metric: OPEN, baseline: 200, current: 401 },
    { metric: PAN, baseline: 1, current: 4 },
  ])
})

test.each([
  [OPEN, 1000, 1500],
  [OPEN, 100, 200],
  [PAN, 1, 3],
  ['cold.visibleMediaSettledMs', 200, 400],
] as const)('accepts exact threshold boundary: %s, %s -> %s', (metric, before, after) => {
  const baseline = report()
  const current = report()
  setMeasurement(baseline, metric, before)
  setMeasurement(current, metric, after)
  expect(comparePerfReports(current, baseline)).toEqual([])
})

test('refuses to compare incompatible fixtures and execution environments', () => {
  for (const change of [
    (value: PerfReport) => {
      value.fixture.sessionStepsPerFrame = 5
    },
    (value: PerfReport) => {
      value.fixture.sessionIterations = 24
    },
    (value: PerfReport) => {
      value.fixture.version++
    },
    (value: PerfReport) => {
      value.fixture.serializedBytes++
    },
    (value: PerfReport) => {
      value.fixture.contentHash = 'd'.repeat(64)
    },
    (value: PerfReport) => {
      value.fixture.demoContentHash = 'd'.repeat(64)
    },
    (value: PerfReport) => {
      value.environment.runtime = 'different runtime'
    },
    (value: PerfReport) => {
      value.environment.renderer = 'hardware GPU'
    },
    (value: PerfReport) => {
      value.environment.browserVersion = 'different browser'
    },
    (value: PerfReport) => {
      value.environment.browserKind = 'chromium'
    },
    (value: PerfReport) => {
      value.environment.platform = 'different/platform'
    },
    (value: PerfReport) => {
      value.environment.viewport.width++
    },
  ]) {
    const current = report()
    change(current)
    expect(() => comparePerfReports(current, report())).toThrow(/does not match/)
  }
})

test('未指定的会话节奏等价于默认值，CI 节奏只能与相同节奏比较', () => {
  const baseline = report()
  const current = report()
  current.fixture.sessionStepsPerFrame = 1
  expect(comparePerfReports(current, baseline)).toEqual([])
  baseline.fixture.sessionStepsPerFrame = 5
  current.fixture.sessionStepsPerFrame = 5
  expect(comparePerfReports(current, baseline)).toEqual([])
})

function openingRounds(value: PerfReport, rounds: number) {
  value.openRounds = rounds
  for (const key of EXPECTED_METRIC_KEYS)
    if (/^(cold|warm)\./.test(key))
      value.samples[key] = Array.from({ length: rounds }, () => value.metrics[key]!)
}

test('打开可独立增加样本，未指定时等价于所有场景使用 rounds', () => {
  const baseline = report()
  const current = report()
  openingRounds(current, 3)
  expect(comparePerfReports(current, baseline)).toEqual([])
  openingRounds(current, 5)
  expect(() => comparePerfReports(current, baseline)).toThrow(/same sample count/)
  openingRounds(baseline, 5)
  expect(comparePerfReports(current, baseline)).toEqual([])
  expect(current.samples[PAN]).toHaveLength(3)
  expect(current.samples['session.retainedBytes']).toHaveLength(3)
  current.samples['warm.firstVisiblePreviewMs']!.pop()
  expect(() => assertCompletePerfReport(current)).toThrow(/round samples/)
})

test.each([0, 1, 2, 3.5, '5', null, NaN])('拒绝无效打开轮数 %s', (rounds) => {
  const value = report()
  Object.assign(value, { openRounds: rounds })
  expect(() => assertCompletePerfReport(value)).toThrow(/at least three opening rounds/)
})

test('五轮中位数保留全部启动抖动样本，持续回退仍按原阈值失败', () => {
  const baseline = report()
  const current = report()
  openingRounds(baseline, 5)
  openingRounds(current, 5)
  current.samples[OPEN] = [199, 200, 201, 1200, 1500]
  current.metrics[OPEN] = 201
  expect(comparePerfReports(current, baseline)).toEqual([])
  current.samples[OPEN] = [199, 200, 401, 1200, 1500]
  current.metrics[OPEN] = 401
  expect(comparePerfReports(current, baseline)).toEqual([
    { metric: OPEN, baseline: 200, current: 401 },
  ])
  current.metrics[OPEN] = 200
  expect(() => assertCompletePerfReport(current)).toThrow(/sample median/)
})

test.each([0, 6, 1.5, '5', null, NaN])('拒绝无效会话节奏 %s', (cadence) => {
  const value = report()
  Object.assign(value.fixture, { sessionStepsPerFrame: cadence })
  expect(() => assertCompletePerfReport(value)).toThrow(/Invalid performance fixture/)
})

test('内存保留量超过相对与 2 MiB 绝对阈值才判回退，缺长会话样本不能通过', () => {
  const baseline = report()
  const current = report()
  const key = 'markdown.retainedBytes'
  setMeasurement(baseline, key, 1024 * 1024)
  setMeasurement(current, key, 3 * 1024 * 1024)
  expect(comparePerfReports(current, baseline)).toEqual([])
  setMeasurement(current, key, 3 * 1024 * 1024 + 1)
  expect(comparePerfReports(current, baseline)).toEqual([
    { metric: key, baseline: 1024 * 1024, current: 3 * 1024 * 1024 + 1 },
  ])
  delete current.samples['session.retainedBytes']
  expect(() => assertCompletePerfReport(current)).toThrow(/complete metric/)
})

test('refuses mismatched scenarios, insufficient rounds, and invalid measurements', () => {
  const current = report()
  current.rounds = 1
  expect(() => comparePerfReports(current, report())).toThrow(/at least three/)
  current.rounds = 3
  delete current.metrics[PAN]
  expect(() => comparePerfReports(current, report())).toThrow(/scenario set/)
  current.metrics[PAN] = NaN
  expect(() => comparePerfReports(current, report())).toThrow(/Invalid performance/)
})

test.each([undefined, 'failed', 'partial'])('rejects non-complete report status: %s', (status) => {
  for (const side of ['current', 'baseline'] as const) {
    const current = report()
    const baseline = report()
    Object.assign(side === 'current' ? current : baseline, { status })
    expect(() => comparePerfReports(current, baseline)).toThrow(/failed or incomplete/)
  }
})

test.each([undefined, 1, 2, 3, '4'])(
  'rejects unsupported versions even when both match: %s',
  (v) => {
    const current = report()
    const baseline = report()
    Object.assign(current, { formatVersion: v })
    Object.assign(baseline, { formatVersion: v })
    expect(() => comparePerfReports(current, baseline)).toThrow(/formatVersion/)
  },
)

test('rejects empty or identically filtered suites, absent samples, and unknown metrics', () => {
  for (const empty of [false, true]) {
    const current = report()
    const baseline = report()
    for (const value of [current, baseline]) {
      if (empty) {
        value.metrics = {}
        value.samples = {}
      } else {
        delete value.metrics[PAN]
        delete value.samples[PAN]
      }
    }
    expect(() => comparePerfReports(current, baseline)).toThrow(/complete metric\/scenario set/)
  }
  const noSamples = { ...report(), samples: undefined }
  expect(() => assertCompletePerfReport(noSamples)).toThrow(/complete metric\/scenario set/)
  const extra = report()
  extra.metrics['unknown.jsMs'] = 1
  extra.samples['unknown.jsMs'] = [1, 1, 1]
  expect(() => assertCompletePerfReport(extra)).toThrow(/complete metric\/scenario set/)
})

test.each([NaN, Infinity, -1, '1', null, undefined])(
  'rejects invalid raw samples: %s',
  (sample) => {
    const value = report()
    value.samples[PAN] = [1, sample, 1] as number[]
    expect(() => assertCompletePerfReport(value)).toThrow(/Invalid performance measurement/)
  },
)

test('rejects sparse or missing rounds, forged medians, and unequal valid round counts', () => {
  const value = report()
  value.samples[PAN] = [1, 1, 1]
  Reflect.deleteProperty(value.samples[PAN], '1')
  expect(() => assertCompletePerfReport(value)).toThrow(/Invalid performance measurement/)
  value.samples[PAN] = [1, 1]
  expect(() => assertCompletePerfReport(value)).toThrow(/round samples/)
  value.samples[PAN] = [1, 2, 3]
  value.metrics[PAN] = 1
  expect(() => assertCompletePerfReport(value)).toThrow(/sample median/)
  value.rounds = 4
  const { runningCards } = value.details as { runningCards: unknown[] }
  runningCards.push(runningCards[0])
  for (const key of EXPECTED_METRIC_KEYS)
    value.samples[key] = [value.metrics[key]!, 0, value.metrics[key]! + 1, 0]
  expect(() => assertCompletePerfReport(value)).not.toThrow()
  expect(() => comparePerfReports(value, report())).toThrow(/same sample count/)
})

test('rejects absent provenance, invalid hashes and incomplete execution metadata', () => {
  for (const value of [
    { ...report(), buildFingerprint: '' },
    { ...report(), measuredAt: 'invalid date' },
    { ...report(), environment: { ...report().environment, runtime: '' } },
    { ...report(), environment: { ...report().environment, renderMode: 'unknown' } },
    { ...report(), fixture: { ...report().fixture, contentHash: '' } },
    { ...report(), fixture: { ...report().fixture, demoContentHash: '' } },
  ])
    expect(() => assertCompletePerfReport(value)).toThrow(/Invalid performance/)
})

test('rejects software fallback mislabeled as hardware even when both reports match', () => {
  for (const renderer of [
    'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)',
    'llvmpipe (LLVM 18.1.8, 256 bits)',
    'Microsoft Basic Render Driver',
    'WebKit WebGL',
  ]) {
    const baseline = report()
    const current = report()
    for (const value of [baseline, current]) {
      value.environment.renderer = renderer
      value.environment.renderMode = 'hardware'
    }
    expect(() => comparePerfReports(current, baseline)).toThrow(/Hardware renderer/)
  }
  const unobserved = report()
  unobserved.environment.renderer = 'unobserved'
  expect(() => assertCompletePerfReport(unobserved)).toThrow(/execution environment/)
})

function demo(prefix: string): { elements: CanvasElement[]; edges: Edge[] } {
  return {
    elements: [
      {
        id: `${prefix}-frame`,
        kind: 'frame',
        x: 10,
        y: 20,
        w: 500,
        h: 400,
        rotation: 0,
        z: 'a0',
        parentId: null,
        locked: false,
      },
      {
        id: `${prefix}-node`,
        kind: 'node',
        x: 30,
        y: 40,
        w: 240,
        h: 180,
        rotation: 0,
        z: 'a0',
        parentId: `${prefix}-frame`,
        locked: false,
        params: { prompt: 'first' },
      },
    ],
    edges: [
      { id: `${prefix}-edge`, from: [`${prefix}-frame`, 'out'], to: [`${prefix}-node`, 'in'] },
    ],
  }
}

test('fixture hashes distinguish equal-length content and normalize only object key ordering', () => {
  expect(fixtureContentHash({ text: 'first' })).not.toBe(fixtureContentHash({ text: 'other' }))
  expect(fixtureContentHash({ x: 1, y: [2, 3] })).toBe(fixtureContentHash({ y: [2, 3], x: 1 }))
  expect(fixtureContentHash([1, 2])).not.toBe(fixtureContentHash([2, 1]))
})

test('demo hashes ignore random IDs and run state while retaining actual geometry and graph data', () => {
  const first = demo('first')
  const second = demo('different')
  second.elements[1]!.run = { id: 'random-run', status: 'queued', at: 12345 }
  expect(demoContentHash(first)).toBe(demoContentHash(second))
  second.elements[1]!.x++
  expect(demoContentHash(first)).not.toBe(demoContentHash(second))
  second.elements[1]!.x--
  second.elements[1]!.params!.prompt = 'other'
  expect(demoContentHash(first)).not.toBe(demoContentHash(second))
  second.elements[1]!.params!.prompt = 'first'
  second.edges[0]!.to[1] = 'another-port'
  expect(demoContentHash(first)).not.toBe(demoContentHash(second))
  second.edges[0]!.to[1] = 'in'
  second.elements[1]!.h++
  expect(demoContentHash(first)).not.toBe(demoContentHash(second))
  second.elements[1]!.h--
  second.elements.push({ ...second.elements[1]!, id: 'note', kind: 'markdown', h: 99 })
  first.elements.push({ ...first.elements[1]!, id: 'note', kind: 'markdown', h: 100 })
  expect(demoContentHash(first)).toBe(demoContentHash(second))
  second.edges[0]!.to[0] = 'missing'
  expect(() => demoContentHash(second)).toThrow(/missing element/)
})

test('accepts observed GPU names while preserving software-mode comparisons', () => {
  for (const renderer of [
    'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)',
    'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080, OpenGL 4.5)',
    'Mesa Intel(R) UHD Graphics 620',
  ]) {
    const baseline = report()
    const current = report()
    for (const value of [baseline, current]) {
      value.environment.renderer = renderer
      value.environment.renderMode = 'hardware'
    }
    expect(comparePerfReports(current, baseline)).toEqual([])
  }
})

test.each([
  { visible: 0 },
  { mounted: 19 },
  { onScreen: 0 },
  { connected: 0 },
  { flowUpdated: false },
])('拒绝运行卡场景的无效观测 %o', (invalid) => {
  const bad = report()
  const { runningCards } = bad.details as { runningCards: object[] }
  Object.assign(runningCards[1]!, invalid)
  expect(() => comparePerfReports(bad, report())).toThrow(/running cards/)
  expect(() => comparePerfReports(report(), bad)).toThrow(/running cards/)
})

test('每轮都必须保留运行卡观测', () => {
  const missing = report()
  const { runningCards } = missing.details as { runningCards: object[] }
  runningCards.pop()
  expect(() => assertCompletePerfReport(missing)).toThrow(/running cards/)
  missing.details = {}
  expect(() => assertCompletePerfReport(missing)).toThrow(/running cards/)
})
