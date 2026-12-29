import { PresetContent } from '@plein/nodes'
import { z } from 'zod'
import type { Catalog } from './plugins'

/**
 * 用已启用的对话模型改写提示词：
 * - optimize：按目标（出图 / 视频）补全主体、景别、光线、运镜等；
 * - translate：中英互译。
 * `@引用` 与 `【占位】` 原样保留。
 */
export const RewritePrompt = z.object({
  text: z.string().trim().min(1).max(8000),
  /** recast：镜头换了角色或形象，只改描述里的外观 */
  mode: z.enum(['optimize', 'translate', 'recast']),
  recast: z
    .object({
      name: z.string().max(100),
      from: z.string().max(4000),
      to: z.string().max(4000),
    })
    .optional(),
  target: z.enum(['image', 'video']).default('image'),
  /** 模型引用 vendor/name:model；不填用第一个已启用的对话模型 */
  model: z.string().optional(),
  /** 改写用的对话模型与最终生成模型分开，后者仅作为创作约束。 */
  generationModel: z.string().max(200).optional(),
  detail: z.enum(['refine', 'expand']).default('expand'),
  /**
   * 优化的结构：auto 在目标是 MiniMax H3 的多模态参考时用 H3 六段结构，其余用通用公式；
   * default 强制通用公式；h3 强制 H3 六段结构（目标须是 H3 模型）。
   */
  structure: z.enum(['auto', 'default', 'h3']).default('auto'),
  inputContext: z
    .object({
      mode: z.string().max(100).optional(),
      references: z.array(z.string().max(200)).max(64),
    })
    .optional(),
  /** 画布上可被 @ 引用的名字，用来识别要原样保留的引用 */
  mentions: z.array(z.string().min(1).max(100)).max(500).optional(),
})
export type RewritePrompt = z.input<typeof RewritePrompt>

export interface RewritePromptResult {
  text: string
  /** 实际使用的模型引用 */
  model: string
}

/** 编辑与还原都核对打开编辑器时的版本。null 表示内置项尚未被修改。 */
export const PresetChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), content: PresetContent }),
  z.strictObject({
    action: z.literal('update'),
    id: z.string().min(1).max(200),
    revision: z.string().nullable(),
    content: PresetContent,
  }),
  z.strictObject({
    action: z.literal('remove'),
    id: z.string().min(1).max(200),
    revision: z.string().min(1),
  }),
])
export type PresetChange = z.infer<typeof PresetChange>
export type PresetChangeResult = { id: string } & Required<Pick<Catalog, 'prompts' | 'presetEdits'>>
