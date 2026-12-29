import { z } from 'zod'

export const Role = z.enum(['owner', 'editor', 'viewer'])
export type Role = z.infer<typeof Role>

export const Principal = z.object({ id: z.string(), role: Role })
export type Principal = z.infer<typeof Principal>

/** 本机单用户模式下的默认身份 */
export const LOCAL_PRINCIPAL: Principal = { id: 'local', role: 'owner' }

/** 浏览器在恢复后的工作区发起写请求时，带上本页读到的同步代号。 */
export const SYNC_EPOCH_HEADER = 'x-plein-sync-epoch'

export const SessionInfo = z.object({
  /** 未登录时为 null */
  principal: Principal.nullable(),
  /** 服务端是否要求登录（监听非本机地址时） */
  authRequired: z.boolean(),
  /** 整库恢复后才有。同一工作区每次恢复都隔离旧的本机缓存与同步通道。 */
  syncEpoch: z.string().uuid().optional(),
  externalCanvas: z.boolean().optional(),
  projectDirectories: z.boolean().optional(),
  /** 要求登录但还没有所有者账号：前端显示创建账号 */
  needsSetup: z.boolean(),
})
export type SessionInfo = z.infer<typeof SessionInfo>
