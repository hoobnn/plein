# Plein 文档

按读者分三类：使用 Plein 的人看「使用」，改代码的人看「开发」，想了解接下来做什么的看「规划」。开发环境、提交规范与验收分层见仓库根目录的 [CONTRIBUTING.md](../CONTRIBUTING.md)，各版本变化见 [releases/](releases/)。

## 使用

| 文档                                                  | 内容                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [做出第一条短剧](guide/first-drama.md)                | 十步上手教程：从安装、配密钥到导出 MP4                                                     |
| [模型平台接入](guide/providers.md)                    | 火山方舟、豆包语音、百炼、MiniMax、OpenAI 与 DeepSeek 的能力、密钥配置、参数映射与已知限制 |
| [智能体与 MCP](guide/agent.md)                        | 小满的三种用法：内置智能体、本机 CLI、对外 MCP                                             |
| [创作、审片与复用](guide/creation-review.md)          | 参考顺序、提示词建议、候选对比、逐镜审核、素材与检查点                                     |
| [进阶参考：画布与精剪](guide/creation-workflow.md)    | 画布操作、五个页面与画布的关系、精剪                                                       |
| [剧本创作](guide/scripts.md)                          | Markdown 剧本编辑、大纲、预览和分镜连接                                                    |
| [线上画布同步](guide/external-canvases.md)            | 即梦全能、即梦短剧和可灵 AI 画布的节点和素材同步                                           |
| [角色档案](guide/characters.md)                       | 角色的分类图片、基础设定、音色与档案                                                       |
| [全景浏览与场景视角](guide/panorama.md)               | 在 2:1 全景图中浏览取景、保存命名视角并用 `@场景/视角` 引用                                |
| [3D 构图与动态预演](guide/stage-motion.md)            | 白模摆位、机位关键帧预演与截图作为画面参考                                                 |
| [Blender 构图交换](guide/blender.md)                  | 将 3D 构图导出到 Blender 编辑并导入渲染图或视频                                            |
| [视频局部加工与识别分句切分](guide/advanced-media.md) | 区域修补、片段替换，以及按语音识别分句准备音频切分                                         |
| [本机数据维护](guide/data-maintenance.md)             | 项目目录、数据迁移、备份与恢复、素材和链接清理                                             |

## 开发

| 文档                                                | 内容                                               |
| --------------------------------------------------- | -------------------------------------------------- |
| [长期架构](dev/architecture.md)                     | 文档模型、渲染、工作流、后端与扩展性的方向         |
| [代码结构与架构评审](dev/architecture-review.md)    | 依赖与分层的现状体检、已落地的收敛与依据           |
| [测试分层与浏览器验收](dev/testing.md)              | 快速测试、组件与 HTTP 合同、e2e 准入与独立验收规则 |
| [插件](dev/plugins.md)                              | 插件清单、节点、Provider、执行器与能力             |
| [平台协议映射](dev/provider-protocols.md)           | 四个内置 Provider 的端点、请求结构与响应格式       |
| [桌面端](dev/desktop.md)                            | Electron 方案、进程结构、打包、签名、发布与更新    |
| [动态合成](dev/motion-composition.md)               | 本地合成渲染、源版本、随包资源与验收脚本           |
| [界面设计规范](dev/design-spec.md)                  | 令牌、尺寸、颜色、图标、动效与通用组件             |
| [创作预设](dev/creative-presets.md)                 | 画面、剪辑、声音与组合的设计依据和维护入口         |
| [创作基线](benchmarks/creative-baselines/README.md) | 固定创作案例与测量字段，测试直接读取这些夹具       |

## 规划

| 文档                                                        | 内容                                               |
| ----------------------------------------------------------- | -------------------------------------------------- |
| [功能规划与取舍](plan/feature-plan.md)                      | 能力优先级与排期、数据合同、未完成与待授权的验收项 |
| [架构调整方案](plan/architecture-refactor-plan.md)          | 代码结构与系统架构要调什么、为什么调、分几阶段做   |
| [创作工作台推进与逐项复核](plan/creative-workbench-plan.md) | 分波依赖、单项交付与验收、独立复核和条件候选       |
| [E1 静态 3D 构图实验](plan/e1-3d-composition.md)            | 文字与 3D 构图参考的对照实验方案（待授权运行）     |
