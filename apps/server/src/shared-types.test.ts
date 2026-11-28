import type { PortType as DocPortType, RunStatus } from '@plein/doc'
import type { LibraryKindId } from '@plein/nodes'
import type { PortType as SdkPortType } from '@plein/plugin-sdk'
import type { JobStatus, LibraryKind } from '@plein/protocol'
import { describe, expectTypeOf, it } from 'vite-plus/test'

// 文档包公开 SDK 的端口类型；任务与资产库的独立投影由类型契约保持一致。
// expectTypeOf 运行时什么都不检查，真正把关的是 typecheck（tsc）
describe('共享类型保持一致', () => {
  it('端口类型、运行状态、资产库分类', () => {
    expectTypeOf<DocPortType>().toEqualTypeOf<SdkPortType>()
    expectTypeOf<RunStatus>().toEqualTypeOf<JobStatus>()
    expectTypeOf<LibraryKindId>().toEqualTypeOf<LibraryKind>()
  })
})
