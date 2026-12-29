/** 子进程回归用的无网络插件。不同版本、模板和贡献从测试目录读取。 */
import { readFileSync } from 'node:fs'
import {
  defineExecutor,
  defineNode,
  definePlugin,
  defineProvider,
  defineServerPlugin,
  PluginManifest,
  type TemplateDefinition,
} from '@plein/plugin-sdk'
import { servePlugin } from '@plein/plugin-sdk/child'
import { z } from 'zod'

const manifest = PluginManifest.parse(JSON.parse(readFileSync('plein-plugin.json', 'utf8')))
const { templates, concurrency }: { templates: TemplateDefinition[]; concurrency: number } =
  JSON.parse(readFileSync('options.json', 'utf8'))
const nodes = manifest.contributes.nodes.map((key) => {
  const [type, version] = key.split('@')
  return defineNode({
    type: type!,
    version: Number(version),
    title: key,
    category: 'text',
    execution: 'job',
    inputs: [],
    outputs: [{ id: 'text', label: '文本', type: 'text' }],
    params: z.object({ text: z.string().default(`v${version}`) }),
  })
})

const executors = nodes.map((node) =>
  defineExecutor(node, async ({ params, providers }) => {
    if (params.text === 'exit') process.exit(42)
    if (params.text === 'callback') {
      const result = await providers.call('text.chat', 'acme/demo:chat', { messages: [] })
      const first = result.outputs[0]
      if (first?.type !== 'text') throw new Error('缺少文本')
      return { text: [{ type: 'text', text: first.text }] }
    }
    return { text: [{ type: 'text', text: `${manifest.version}/${node.version}/${params.text}` }] }
  }),
)

const providers = manifest.contributes.providers.map((id) =>
  defineProvider({
    id,
    title: id,
    limits: { concurrency },
    settings: z.object({}),
    secrets: [],
    models: [
      { id: 'chat', title: '对话', capabilities: ['text.chat'] },
      { id: 'preferred', title: '首选', capabilities: ['text.chat'] },
    ],
    modelCatalog: {
      defaultFor: (capability) => (capability === 'text.chat' ? 'preferred' : undefined),
      resolve: (remote) => (remote === 'alias' ? 'preferred' : undefined),
    },
    listRemoteModels: async () => [{ id: 'alias' }, { id: 'extra' }],
    remoteModelsScope: ['text.chat'],
    voiceClone: {
      voiceId: 'slot',
      hint: '复刻样本',
      clone: async ({ voiceId }) => ({ status: 'training', voiceId }),
      status: async (voiceId) => ({ status: 'ready', voiceId }),
    },
    voiceDesign: {
      voiceId: 'generated',
      hint: '设计说明',
      maxPromptLength: 100,
      maxPreviewLength: 100,
      design: async ({ voiceId }) => ({ status: 'ready', voiceId }),
    },
    submit: async () => ({ state: 'pending', remoteId: 'accepted-once', pollAfterMs: 30_000 }),
    poll: async (remoteId) => ({ state: 'succeeded', outputs: [{ type: 'text', text: remoteId }] }),
  }),
)

servePlugin(
  defineServerPlugin(definePlugin({ manifest, nodes, templates }), { executors, providers }),
)
