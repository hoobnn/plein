<div align="center">

<img src="apps/web/public/plein-icon.png" width="112" alt="Plein" />

# Plein

**开源 AI 无限画布，让故事在这里展开。**<br/>
从一句创意开始，剧本、分镜、镜头与配音在画布上铺开，和 AI Agent 一起完成你的作品。

[![CI](https://github.com/hoobnn/plein/actions/workflows/ci.yml/badge.svg)](https://github.com/hoobnn/plein/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/hoobnn/plein)](https://github.com/hoobnn/plein/releases)
![Platform](<https://img.shields.io/badge/platform-macOS%20(Apple%20芯片)%20%7C%20自部署-lightgrey>)

**简体中文** · [English](README.en.md)

[官网](https://plein.ikuyu.com/) · [快速开始](#快速开始) · [功能](#功能) · [文档](#文档) · [参与开发](CONTRIBUTING.md)

</div>

Plein 是一款开源（AGPL-3.0）的 AI 短剧创作工具：创意、剧本、角色、分镜、镜头图、视频、配音到成片都是一张无限画布上连好线的节点，每一步可看可改、可单独重做。提供 macOS（Apple 芯片）桌面版，也可以用 Docker 自部署；数据留在本机，接入火山方舟、豆包语音、阿里云百炼、MiniMax、OpenAI 与 DeepSeek，用你自己的模型平台账号生成。

> [!NOTE]
> Plein 目前处于**测试迭代阶段**，最新版本见 [Releases](https://github.com/hoobnn/plein/releases/latest)（macOS Apple 芯片）。主流程已在真实平台（阿里云百炼、豆包语音、MiniMax）上完成端到端验证，但版本之间的数据格式和交互仍可能调整，重要项目请定期导出项目包备份。

![画布：每个镜头的分镜图、视频和逐句配音](docs/images/canvas.png)

## 为什么是 Plein

- **全流程呈现在画布上**：剧本、角色卡、分镜、镜头图、视频、配音、序列都是画布上连好线的节点，没有黑盒。修改任意一步，下游哪些节点需要重新运行一目了然。
- **改一处，只重做一处**：改了剧本、台词或角色设定，「查看影响」列出受影响的镜头和建议，只重做勾选的，其余结果原样保留；生成前可以看到实际送进模型的提示词和参考图。
- **先审核，再付费生成**：插入模板只搭建骨架，不会自动调用模型。单节点生成前显示模型的配置费用估算，先审核分镜和镜头图，再分批生成视频和配音；任意镜头均可更换候选、重新生成或手动替换。
- **数据由你掌控**：画布、SQLite 数据库和素材保存在运行 Plein 的电脑上。平台密钥只存在服务端，不进画布、不进浏览器。
- **多平台开箱可选**：内置火山方舟、豆包语音、阿里云百炼、MiniMax、OpenAI 与 DeepSeek，节点按所选模型自动给出参数；新平台可通过插件接入。
- **由 AI 代为操作**：内置智能体「小满」可以读取画布、创建节点、批量生成分镜、加工素材；也可以交给本机已登录的 Claude Code / Codex，或通过 MCP 让 Cursor、Claude Desktop 直接操作画布。

## 功能

### 画布

- PixiJS（WebGL）渲染的无限画布，基于 Yjs 的文档模型：撤销重做、刷新和重启不丢、多标签页同步
- 图片、视频、音频、Markdown、TXT、DOCX 参考正文拖拽、粘贴或整个文件夹导入；视频和音频用自绘播放器
- 小地图、分组导航、图层侧栏、故事 / 主体 / 镜头 / 成片页面、整理画布、多选浮动工具条、⌘K 命令面板（切换页面、打开面板、执行画布操作）、浅色 / 深色主题

### 生成节点

- 文本、图片、视频、配音、配乐节点；参数表单按所选模型生成，支持 9 种画幅
- 视频模式可选文生视频、首帧、首尾帧、多模态参考（图片 / 视频 / 音频），支持生成数量和同步音频
- 局部重绘：框选或涂抹区域进行原生蒙版重画，其余保持原图（百炼万相图像编辑）
- 取帧续镜：从视频尾帧或任意一秒接出下一镜，沿用模型与画幅；父视频重生成后提示一键换新首帧
- 分镜组：对分组框内图片编号排序、一键排版，本地拼成带实际像素标注的大图；宫格切分自动成组
- 镜头与风格条：运镜、景别、角度、光影、风格提示词预设，支持明显冲突提示与风格卡保存
- 提示词里 `@` 引用角色 / 场景 / 道具 / 风格卡（支持重名消歧）；行首 `/` 选用三视图、表情九宫格、多机位、四格剧情等预设
- 按能力在设置中指定默认模型，节点可单独覆盖，启用新平台不会悄悄替换已有模型
- 提示词优化与翻译；每次生成保留候选与历史，下游只用采用的版本
- 图片精修：百炼原生 AI 放大 / 扩图，Seedream 透明主体图层

### 剧本与短剧创作

- 五个页面走完一部短片：「故事」写剧本并一键拆成镜头，「主体」定人物、场景和道具，「画面」和「视频」逐镜确认版本（重生成在后台进行），「成片」配音、配乐、加字幕并导出
- 镜头可随时加、删、复制和拖动排序；画面支持重生成、按修改要求调整或上传替换；人物跨集复用，画面、视频和配音可一次补齐
- 所有内容同时是画布上的节点和连线，想自由视图或查看依赖时随时切到「画布」
- 3D 构图（实验）：摆人物占位、基础姿态、场景件和机位，支持动态预演、截图作为镜头图参考，以及与 Blender 交换场景和渲染结果
- 五轨精剪时间线（画面、对白、音效、配乐、字幕），支持入出点、逐段转场与变速、配乐闪避、响度标准化、字幕样式与浏览器内预览
- 服务端 ffmpeg 导出 MP4（9:16 / 16:9，1080p / 720p），烧录中文字幕，支持语音识别对齐字幕时间轴与逐句编辑
- 导出剪辑工程（OTIO / FCPXML / SRT），连同素材打包

### 素材加工

- 图片：裁剪、旋转、镜像、宫格切分
- 视频：截取、变速、抽帧入库、音视频分离、局部区域修补与片段替换
- 音频：截取、手动切分（支持按语音识别分句准备区间）、保音调变速

每次加工生成带来源记录的新素材，原文件不变。选中素材后的「媒体工具」按本地处理、AI 草稿和提示词配方分组，支持多选批量处理；创建 AI 草稿不会自动调用模型。

### 项目与资产库

- 一个项目可包含多张画布；本机可为项目指定[项目目录](docs/guide/data-maintenance.md#设置项目目录)，自动保存画布和引用素材副本
- [线上画布同步](docs/guide/external-canvases.md)：支持即梦全能画布、即梦短剧画布和可灵 AI 画布，可将主体与时间轴接入 Plein 原生节点，比较改动、传递素材与处理冲突
- 「设置 → 数据与备份」支持定时 / 手动备份、恢复、空间统计、素材回收和清理符号链接，详见[本机数据维护](docs/guide/data-maintenance.md)
- 资产库分角色、场景、道具、风格、特效五类，跨画布、跨项目复用，支持与画布卡片双向按字段同步或固定旧版
- 角色图片制作：支持全身 / 半身 / 设定图 / 情绪九宫格四类槽位，从槽位创建草稿、采用后归档并设独立封面
- 场景视角档案：同一地点保存命名机位、描述与参考图（支持从 2:1 全景图浏览截取），用 `@场景/视角` 明确引用
- 音色管理：上传人声样本在 MiniMax 或豆包上复刻，进行音色设计，或登记平台已有音色，供角色卡和配音节点选用
- 本机第三方插件：放入数据目录 `plugins/`，审核权限后启用；独立进程运行，联网与密钥由 Plein 按清单放行，见[插件](docs/dev/plugins.md)
- 项目包（`.plein`）：导出整个项目（画布、素材、资产库、采用结果与运行记录，可选历史候选）用于跨机迁移，导入前校验版本与哈希并列出缺失模型、音色和插件，不含平台密钥

### 运行与任务

- 支持单节点运行、运行到此处（含上游）、运行下游、整组运行；命中缓存直接沿用已有结果
- 任务队列持久化在 SQLite 中，关闭页面继续运行，服务重启后自动恢复查询已提交的远端任务
- 实际输入预览与影响分析：生成前查看所用模型、费用估算、展开 `@` 后的提示词与实际送入的参考图；改动后按依赖列出受影响节点与建议（重做 / 审查 / 保留），只重做勾选的
- 失败恢复：提交结果未知或下载失败时不自动重复提交（避免重复计费），提供「再查一次」「重新获取」及高级选项续查

### 智能体「小满」

- 内置智能体：用默认对话模型（需支持工具调用）操作画布，无需额外软件
- 本机 CLI：调用本机已登录的 Claude Code 或 Codex，使用你自己的账号和额度
- 对外开放 MCP：支持 Claude Code、Claude Desktop、Cursor 等连入本机 Plein
- 支持计划模式、按轮撤销画布改动，以及按确认模式处理生成和删除
- 修改方案：先列出待改字段、待重做节点和预计调用次数，可逐项调整并按范围（只改文字 / 只出候选图 / 全部）批准

详见 [智能体与 MCP](docs/guide/agent.md)。

### 模型平台

| 平台       | 对话               | 图片                         | 视频                                 | 语音与音频                              |
| ---------- | ------------------ | ---------------------------- | ------------------------------------ | --------------------------------------- |
| 火山方舟   | Doubao Seed        | Seedream                     | Seedance                             | —                                       |
| 豆包语音   | —                  | —                            | —                                    | 语音合成、Seed Audio 音乐音效、极速识别 |
| 阿里云百炼 | 千问（含工具调用） | Qwen Image、万相、可灵、Vidu | 万相、HappyWan、可灵、Vidu、PixVerse | Qwen Audio、CosyVoice、语音识别         |
| MiniMax    | M 系列             | MiniMax 图片                 | H3 系列                              | speech 系列配音、语音识别               |
| OpenAI     | GPT 系列           | GPT Image                    | —                                    | —                                       |
| DeepSeek   | DeepSeek           | —                            | —                                    | —                                       |

各平台的参数映射与能力边界见 [模型平台接入](docs/guide/providers.md)。新平台、节点和模板可以通过插件接入，见 [插件](docs/dev/plugins.md)。

## 快速开始

### 桌面端（macOS，推荐）

在运行 macOS 13 或更高版本的 Apple 芯片 Mac 上，从 [Releases](https://github.com/hoobnn/plein/releases/latest) 下载 `Plein-<版本>-macOS-arm64.dmg`，拖进「应用程序」即可。已签名并经 Apple 公证，自带 ffmpeg，启动后会自动检查更新，也可以从菜单「Plein → 检查更新…」手动检查。

Windows 和 Intel Mac 用户请用下方的 [Docker 自部署](#docker-自部署)。

`pnpm dist:desktop` 仅构建 macOS 安装包。在 Mac 上自行打包前，请先按[桌面端文档](docs/dev/desktop.md)准备构建工具和随包的 ffmpeg、ffprobe。

### Docker 自部署

```bash
git clone https://github.com/hoobnn/plein.git && cd plein
docker compose up -d
```

不提供预构建镜像，`compose` 会从源码构建。请在运行 Docker 的电脑上打开 <http://localhost:8787>。镜像内置 ffmpeg 和中文字体，画布、素材和数据库保存在 `plein-data` 卷中。手动复制整个卷前，请先用 `docker compose stop` 停止服务。

默认只允许本机访问且免登录。如果 Docker 运行在另一台服务器上，请按 [compose.yaml](compose.yaml) 的注释调整端口绑定并删除 `PLEIN_AUTH`，再运行 `docker compose up -d` 应用配置。用服务器地址和端口访问，首次打开时创建所有者账号。

### 从源码运行

需要 Node ≥ 24、pnpm 12 和本机 ffmpeg（用于视频封面、音频波形和导出；烧字幕需要带 libass 的构建）。

```bash
pnpm install && pnpm build && pnpm start   # http://localhost:8787
```

### 接入模型

1. 打开设置 →「模型平台」，填写密钥并保存，保存后自动启用。内置模型平台默认关闭；密钥在此处配置即可，无需写入环境变量。百炼、豆包语音和 DeepSeek 的连接测试只检查是否填写（显示「已填写，未验证」），第一次生成时才真正验证密钥。
2. 新建项目，在空画布上点「剧本」或「让小满帮我搭」，也可以从空白画布自由搭建。第一次做短剧，按[做出第一条短剧](docs/guide/first-drama.md)走一遍。
3. 「模型平台」顶部的「默认模型」里确认每种能力用哪个模型（启用平台后会先填上它声明的默认模型）；新建的节点带上默认模型，也可以在节点的生成器里另选，然后运行。

<details>
<summary><b>环境变量</b></summary>

| 变量                                       | 默认                               | 说明                                                    |
| ------------------------------------------ | ---------------------------------- | ------------------------------------------------------- |
| `PLEIN_HOST` / `PLEIN_PORT`                | `127.0.0.1` / `8787`               | 监听地址                                                |
| `PLEIN_DATA_DIR`                           | `./data`                           | 数据目录                                                |
| `PLEIN_AUTH`                               | 本机地址为 `none`，否则 `password` | `password` 时用 Better Auth 登录，只允许一个所有者账号  |
| `PLEIN_PUBLIC_URL`                         | 按请求推断                         | 反向代理后的对外地址                                    |
| `PLEIN_ALLOWED_HOSTS`                      | 空                                 | 免登录模式下额外允许的主机名，逗号分隔                  |
| `PLEIN_IMPORT_ROOTS`                       | 用户主目录                         | 外部 AI 用本机路径导入 / 保存文件的目录，路径分隔符分隔 |
| `PLEIN_MAX_UPLOAD_MB`                      | `2048`                             | 单个文件上限                                            |
| `PLEIN_MAX_JOBS`                           | `12`                               | 同时运行的节点任务数上限                                |
| `PLEIN_FFMPEG_PATH` / `PLEIN_FFPROBE_PATH` | 从 `PATH` 查找                     | ffmpeg / ffprobe 可执行文件                             |
| `PLEIN_SUBTITLE_FONT`                      | fontconfig 里的 Noto Sans CJK SC   | 字幕字体文件，导出烧字幕和剪辑预览共用                  |
| `PLEIN_AGENT`                              | 免登录模式下开启                   | 设为 `0` 关闭本机 CLI 智能体                            |

</details>

<details>
<summary><b>数据存在哪</b></summary>

- Docker：`plein-data` 卷
- 源码运行：仓库下的 `data/`，可用 `PLEIN_DATA_DIR` 覆盖
- 桌面端：macOS `~/Library/Application Support/plein/data`，Windows `%APPDATA%\plein\data`，Linux `~/.config/plein/data`

三种方式共用相同的目录结构，包含 `plein.db`（SQLite）、`assets/`（素材）、`exports/` 和平台配置等。免登录模式可用「设置 → 数据与备份」创建[一致快照](docs/guide/data-maintenance.md)。手动迁移时，先完全退出 Plein 或停止服务，再复制整个数据目录。运行中只复制 `plein.db` 会漏掉仍在 WAL 日志中的改动。

</details>

## 常见问题

**Plein 是什么？** 开源的 AI 短剧创作工具，核心是一张无限画布，剧本、分镜、镜头、视频、配音和成片都是可单独返工的节点。

**Plein 收费吗？** 本身免费，以 AGPL-3.0 开源。生成图片、视频和配音用你自己的模型平台账号，由平台按用量计费。命中缓存时会沿用已有结果，选择重新生成会向平台发起新请求。

**支持哪些 AI 模型？** 火山方舟（Doubao Seed、Seedream、Seedance）、豆包语音、阿里云百炼（千问、Qwen Image、万相、Qwen Audio，以及可灵、Vidu、PixVerse）、MiniMax（M 系列、图片、H3 视频与配音）、OpenAI（GPT、GPT Image）和 DeepSeek，明细见[模型平台](#模型平台)。新平台可通过插件接入。

**能在什么系统上用？** 桌面版支持 macOS 13 及以上的 Apple 芯片 Mac。Windows、Intel Mac 和 Linux 用户可用 [Docker 自部署](#docker-自部署)。

**数据和密钥存在哪？** 数据保存在运行 Plein 的电脑上，密钥只保存在服务端。备份请参阅[本机数据维护](docs/guide/data-maintenance.md)。如需手动复制，请先停服，再复制整个数据目录。

**能让 AI 智能体操作画布吗？** 可以：内置智能体「小满」、本机已登录的 Claude Code / Codex，或通过 MCP 让 Cursor、Claude Desktop 连入。外部 MCP 可按令牌限制读写、运行与删除。视频生成和删除会先请求确认，单次图片、文本或配音生成可直接产生费用。

**界面是中文还是英文？** 目前应用界面和大部分文档只有简体中文。

## 文档

完整索引见 [docs/](docs/README.md)。常用的几篇：

- [做出第一条短剧](docs/guide/first-drama.md)：从安装到导出 MP4 的十步教程
- [模型平台接入](docs/guide/providers.md)：各平台能力、配置与边界
- [智能体与 MCP](docs/guide/agent.md)：小满、本机 CLI、对外 MCP
- [长期架构](docs/dev/architecture.md)：文档模型、渲染、工作流、后端

## 参与开发

开发环境、命令、代码结构、分支与提交规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 技术栈

React 19 · Vite+ · Tailwind v4 · PixiJS v8 · Yjs · Hono · SQLite（Drizzle）· Better Auth · ffmpeg · Electron

## 许可证

[GNU AGPL v3.0](LICENSE)：允许商用、修改与分发，但衍生作品（包括通过网络提供的服务）必须以相同许可证开源。
