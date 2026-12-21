import { createModelbay, ModelRegistry, type PlatformAdapter } from 'modelbay'
import { nodeAdapters } from 'modelbay/node'

// 平台、模型声明、别名和默认值都取自 modelbay 的平台注册表，含 Node 扩展。
// 密钥和请求上下文由宿主按调用传入，这里不读取进程环境变量里的密钥。
const sdk = createModelbay({ adapters: await nodeAdapters(), secrets: {} })

/** modelbay 提供的全部计费渠道 */
export const channels = sdk.adapters.flatMap((adapter) => adapter.channels)

export function channelAdapter(channel: string): PlatformAdapter {
  const adapter = sdk.adapters.find((item) => item.channels.includes(channel))
  if (!adapter) throw new Error(`modelbay 没有渠道 ${channel}`)
  return adapter
}

/** 内置平台共用一份注册表；单独构造的适配器只解析自己带的声明。 */
export function registryFor(adapter: PlatformAdapter): ModelRegistry {
  return sdk.adapters.some((item) => item.models === adapter.models)
    ? sdk.registry
    : new ModelRegistry().add(...adapter.models)
}
