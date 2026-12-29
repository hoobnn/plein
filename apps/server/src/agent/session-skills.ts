import type { AgentKind, AgentSkill, AgentSkillCatalog, AgentSkillDetail } from '@plein/protocol'
import { AgentSkills, SkillError } from './skills'
import { AgentError } from './session-types'

/**
 * 技能目录的会话侧入口：把技能层的错误翻译成会话统一的 AgentError。
 * 技能本身的管理在 skills.ts，这里只负责对外语义。
 */

/** 技能目录：内置指南与本机 CLI 技能 */
export function skillsCatalog(
  manager: AgentSkills,
  ownerId: string,
  agent: AgentKind,
  refresh = false,
): Promise<AgentSkillCatalog> {
  return manager.catalog(ownerId, agent, refresh)
}

async function skillRequest<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof SkillError) throw new AgentError(error.code, error.message)
    throw error
  }
}

/** 发送前按实际选区校验技能，沿用目录与详情的错误码。 */
export function resolveSkill(
  manager: AgentSkills,
  ownerId: string,
  agent: AgentKind,
  id: string,
  selection: readonly string[],
): Promise<AgentSkillDetail> {
  return skillRequest(() => manager.resolve(ownerId, agent, id, selection))
}

/** 一份技能的完整说明（正文只在内置指南里有） */
export function skillDetail(
  manager: AgentSkills,
  ownerId: string,
  agent: AgentKind,
  id: string,
): Promise<AgentSkillDetail> {
  return skillRequest(() => manager.detail(ownerId, agent, id))
}

/** 启用或停用一份技能 */
export function skillToggle(
  manager: AgentSkills,
  ownerId: string,
  agent: AgentKind,
  id: string,
  enabled: boolean,
): Promise<AgentSkill> {
  return skillRequest(() => manager.toggle(ownerId, agent, id, enabled))
}
