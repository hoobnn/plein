# 模型平台接入

模型平台以内置服务端插件的形式加载，默认关闭，在设置页填好配置后启用。节点里能选哪些模型，由平台自己声明。服务端不替节点挑模型：每种能力（文本、图像、视频、配音、配乐、音效、识别）在「设置 → 模型平台 → 默认模型」里有一个默认模型，新建节点时写进节点，节点上可以另选。还没设默认模型时，启用平台后取它支持该能力的第一个模型并记住，之后再启用别的平台不会改；默认模型所在的平台停用后，换成仍启用的平台里的第一个。打开旧画布时，模型留空的节点补成当前默认模型。生成按所选渠道计入按量 API 或独立套餐，模型出现在目录里，不代表你的账号已经开通了它的权限。

| 平台 / Provider ID                    | 已接入能力                                                                                                                                                      | 密钥                                                                      |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| MiniMax `minimax/api`                 | M4 / M4 Highspeed / M3.1 Flash / DeepSeek-Flash 等对话、image-01 图片、H3 / Highspeed / Lite / Max 视频、speech-2.8 配音、声音复刻 / 音色设计、Music 3.0 纯音乐 | `MINIMAX_API_KEY`                                                         |
| 豆包语音 `doubao/speech`              | TTS 2.0、已有声音复刻 1.0 / 2.0 合成、声音复刻 2.0 / 音色设计、Seed Audio 音乐 / 音效、极速录音识别                                                             | `VOLC_SPEECH_API_KEY`，或 `VOLC_SPEECH_APP_ID` + `VOLC_SPEECH_ACCESS_KEY` |
| 百炼 `aliyun/bailian`                 | 千问对话、Qwen Image / 万相图片、万相局部重绘、Wan 3.0 视频、Qwen TTS / ASR                                                                                     | `DASHSCOPE_API_KEY`                                                       |
| 百炼 Token Plan `aliyun/bailian-plan` | 小满内置智能体对话                                                                                                                                              | `BAILIAN_TOKEN_PLAN_API_KEY`                                              |
| 千问 Token Plan `aliyun/qwen-plan`    | 小满内置智能体对话                                                                                                                                              | `QWEN_TOKEN_PLAN_API_KEY`                                                 |
| 方舟 `volc/ark`                       | Seed 对话、Seedream 图片、Seedance 视频、Seed Audio 1.5 配乐和音效                                                                                              | `ARK_API_KEY`                                                             |
| 方舟 Agent Plan `volc/ark-plan`       | 内置 Agent 对话、Seedream 图片、Seedance 视频、TTS / ASR                                                                                                        | `ARK_AGENT_PLAN_API_KEY`                                                  |
| OpenAI `openai/api`                   | GPT-6 系列对话与内置 Agent、GPT Image 2.6 / 2.5 生图 / 多参考图 / 蒙版编辑                                                                                      | `OPENAI_API_KEY`                                                          |

## 图片和视频参数

参数由具体模型声明，界面、服务端实际输入预览及执行前校验使用同一份图片组合限制。普通图片节点不再统一限制为 4 张，按下表收窄；视频「数量」仍为分别提交的任务条数。切换模型会校正不支持的值；修改画幅、参考图或组图模式后出现不兼容的历史参数时，提交前说明原因，用户修改后再运行。

| 图片模型                 | Plein 分辨率选项   | 单次输出 / 参考图         | 限制                                                                                                                            |
| ------------------------ | ------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| MiniMax image-01         | 默认、1K、2K       | 1–9 / 1                   | 显式档位按长边换算，宽高均须为 512–2048、8 的倍数；1K 与 21:9 不兼容，只提供默认或 2K，避免把超宽画幅挤成 2:1                   |
| MiniMax image-01-live    | 默认               | 1–9 / 1                   | 中国区官方文生图和图生图接口均列出；不支持 21:9、自定义宽高和分辨率档位；画风可选漫画、元气、中世纪、水彩，权重 (0,1]，默认 0.8 |
| Seedream 5.0 Pro / Flash | 默认、1K、1.5K、2K | 1 / 10                    | 不支持组图和 seed；支持智能画幅                                                                                                 |
| Seedream 5.0 Lite        | 默认、2K、3K、4K   | 1–15 / 14                 | 参考图与输出合计最多 15 张；不支持 seed；目录保留既有下线提示                                                                   |
| Qwen Image 3.0 / Pro     | 默认、1K、2K       | 1–6 / 3                   | K 档位是 Plein 按总像素换算的快捷选项，实际发送 `宽*高`；总像素 512²–2048²、比例 1:8–8:1；指定档位须选具体比例                  |
| Wan 2.7 Image Pro        | 默认、1K、2K、4K   | 普通 1–4、组图最多 12 / 9 | 4K 仅无参考图且关闭组图时可选；编辑和组图最高 2K；总像素下限 768²、比例 1:8–8:1                                                 |

图片具体比例选项为 21:9、16:9、3:2、4:3、1:1、3:4、2:3、9:16，各模型再按限制收窄。Seedream 和百炼支持智能画幅；MiniMax 不提供。MiniMax 的「默认」发送原生比例，16:9 为 1280×720、21:9 为 1344×576，并不等于显式 1K 档位。

百炼「更多参数」支持自定义 `宽*高`（也接受 `宽x高`），优先于画幅和分辨率；仍按当前模式校验总像素和比例。Qwen 的 `auto` / 智能画幅且无档位通过省略 `size` 交给模型选择；Wan 的智能画幅配合档位发送原生 `1K/2K/4K`，有参考图时跟随最后一张参考图，无参考图时为正方形。未选档位的具体比例保留原有像素映射，避免旧画布尺寸无故变化。

Qwen 还提供提示词扩写、扩写方式和思考模式；智能体扩写仅文生图可用。Wan 提供组图模式，张数表示最大输出数，实际数量由模型决定。MiniMax 两种图片模型都提供提示词优化和水印，live 另提供画风与权重。`image-01-live` 的国际区文档未列出该模型，本轮没有做国际区云端调用，不能把中国区文档视为国际区账号权限证明。

| 视频模型                 | 分辨率                | 整数秒范围 | 智能时长                                   |
| ------------------------ | --------------------- | ---------- | ------------------------------------------ |
| MiniMax H3               | 768P、2K              | 4–15       | 不支持                                     |
| H3 Highspeed / Lite      | 480P、768P            | 4–15       | 不支持                                     |
| H3 Max                   | 480P、768P            | 5–15       | 不支持                                     |
| Seedance 2.6             | 720p、1080p、4k       | 4–30       | 支持                                       |
| Seedance 2.5             | 480p、720p、1080p、4k | 4–30       | 支持                                       |
| Seedance 2.0             | 480p、720p、1080p、4k | 4–15       | 支持                                       |
| Seedance 2.0 Fast / Mini | 480p、720p            | 4–15       | 支持                                       |
| Wan 3.0 / Prime          | 480P、720P、1080P     | 2–30       | 支持，通过更多参数开启，发送 `duration=-1` |

视频比例为智能、21:9、16:9、4:3、1:1、3:4、9:16，模式约束继续适用：H3 文生视频与 Lite 参考模式须具体比例，H3 首尾帧和 Seedance 2.5 首帧 / 首尾帧跟随图片；Seedance 2.5 编辑跟随原视频比例和时长。Wan 参考视频、音频各自总时长最多 15 秒；有视频输入时，已指定的输入加输出总时长不超过 30 秒，本地读取素材时长后在上传前校验。Agent Plan 复用所接入 Seedance 的参数，不支持草稿模式。

本轮官方来源：[MiniMax 文生图](https://platform.minimax.cn/docs/api-reference/image-generation-t2i)、[MiniMax 图生图与 live 画风](https://platform.minimax.cn/docs/api-reference/image-generation-i2i)、[Qwen 图像生成与编辑](https://help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference)、[万相 2.7](https://help.aliyun.com/zh/model-studio/wan-image-generation-and-editing-api-reference)、[万相 3.0](https://help.aliyun.com/zh/model-studio/wan3-video-generation-guide)、[Seedream API](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh)、[Seedance 规格](https://docs.volcengine.com/docs/ark/seedance-2-5?lang=zh)。本轮校验为离线契约、界面参数和服务端测试，不代表账号权限或真实产物已验收。

## 配置

1. 在设置页填写平台的密钥、地域等信息，点击保存。
2. MiniMax / 方舟可以「测试连接」：分别调用模型列表 / 视频任务列表接口，不会触发生成。测试通过，也不代表每个模型都能用。
3. 百炼 / 豆包语音的连接测试只检查密钥有没有填，状态显示「已填写，未验证」：远端密钥、网络、模型权限和余额都要到第一次生成时才会真正验证。
4. 启用平台，然后在图片、视频、配音等节点里选模型、运行。选择器支持按平台、模型名称或 ID 搜索，标出默认模型，并按当前用户记住最近六个选择。设置页的「已配置」仅表示所需配置完整；远端调用是否可用仍以连接检查和实际任务回执为准。密钥由宿主保存，不会写进画布。

同一平台可以添加多组带标签的密钥，并在设置里切换当前使用的一组；地域、存储等非敏感设置仍由整个平台共用。

支持模型列表接口的平台（MiniMax、火山方舟按量、百炼兼容模式）会在保存密钥、切换密钥组或修改相关设置后自动拉取一次远端模型列表，也可以在设置的平台卡片里点「刷新模型列表」。结果按「平台 + 密钥 + 地域等相关设置」缓存 24 小时，失败只记录原因，不影响内置目录。列表只覆盖各平台的对话模型（覆盖范围由适配器声明）：范围内的内置模型按远端返回与否标「未在远端列表」；远端新发现的对话模型带「新」徽标，可复用平台对话路径以通用参数生成，其他能力的新模型仅在设置的模型列表里展示，不进生成器，是否真正可用以内置目录收录与平台实际表现为准。兼容对话渠道的列表不参与合并，只作为设置里「模型 ID」输入框的候选，用「刷新模型候选」拉取。豆包（语音）没有公开的模型列表接口，不提供刷新。

MiniMax 默认走中国区 `api.minimax.cn`，也可以选国际区 `api.minimax.io`，密钥要和地域对应。百炼支持北京、新加坡、美国三个地域；业务空间 ID 留空时，使用该地域的 DashScope 兼容端点。方舟默认北京地域；要用自定义模型，先在平台设置里填好模型 / Endpoint ID，再在模型列表里选「自定义」。

百炼 Token Plan 与千问 Token Plan 分开配置。每个渠道仅使用自己的套餐密钥和域名，不回退到按量接口。启用后在「小满 → 内置 → 对话模型」中选择支持工具调用的模型，标有「团队版」的模型需对应权限。套餐不会作为普通节点的默认模型。按量百炼的语音识别节点可用 Qwen Audio 3.1 ASR Flash 获取带时间戳的分句，异步文件转写不在同步识别列表内。

火山方舟 Agent Plan 套餐单独作为平台「火山方舟 Agent Plan」（`volc/ark-plan`），填写 Agent Plan 专属 API Key（不能和其他方舟 Key 混用），扣套餐额度。

- **内置 Agent**：启用平台后，在助手的「对话模型」中选择 Doubao Seed、DeepSeek、GLM 或 Kimi 等套餐模型，也可在平台设置填写自定义套餐对话模型。套餐文本模型仅供内置 Agent 使用，不会出现在普通画布文本生成、提示词改写和默认生成模型里。对话走 `https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions`。
- **图片 / 视频**：支持套餐内 Seedream Pro / Flash 和 Seedance 2.5 / 2.0 / Fast / Mini；Small / Medium 档不含视频。模型 ID 与按量方舟平台保持一致，请求时自动换为套餐预置名。Seedream Lite 和 Seedance 草稿模式不支持。视频参考存储在此平台单独配置。
- **语音合成**：`doubao-seed-tts-2.0` 使用套餐专属 HTTP 接口，支持预置音色、自填预置音色 ID、语速和语音指令，以及 MP3 / WAV 输出。声音复刻、音色设计、音乐和音效没有接入套餐，继续使用各平台已有能力。
- **语音识别**：`doubao-seed-asr-2.0` 使用套餐专属 WebSocket 接口，读取本地 WAV、MP3 或 Ogg Opus，返回全文及平台提供的分句时间戳。最多 100 MB；不是普通豆包语音的录音极速识别接口。
- **自动获取模型**：可选填写 `ARK_PLAN_ACCESS_KEY` 和 `ARK_PLAN_SECRET_KEY`（设置页的「模型目录 Access Key / Secret Key」），复用平台模型列表的自动拉取、24 小时缓存和手动刷新。官方目录接口只接受 AK/SK，专属 API Key 不能替代它们；无需查询目录时不填，内置目录照常可用。这组凭证仅用于目录查询，与视频参考存储的 AK/SK 分开。目录反映套餐产品支持范围，不代表当前账号的套餐档位权限；新发现的文本模型可用于内置 Agent，其他未适配模型仅展示。

向量化和 Harness 没有作为生成模型接入：Plein 当前没有对应向量化能力，搜索、记忆等 Harness 也不是可直接套用生成接口的模型。参见官方[套餐概览](https://docs.volcengine.com/docs/ark/agent-plan-personal-plan-overview?lang=zh)、[语音接入](https://docs.volcengine.com/docs/ark/agent-plan-personal-voice-model?lang=zh)及[套餐模型目录 API](https://ark.volcengine.com/region:cn-beijing/docs/list-ark-agent-plan-model-api.md)。

## 接口实现

适配器以官方接口文档为契约，直接调用宿主提供的 `ctx.fetch`，没有引入云厂商 SDK。这样域名许可、密钥访问、资产归属、取消信号和异步任务轮询都由宿主统一把关。每个平台各自声明模型、设置、密钥和所需的最小网络权限；生成的产物经宿主写入资产库。

各平台的请求构造、响应解析、错误归类与模型声明都在 modelbay 适配器里，`packages/providers/src/bridge.ts` 的 `adapterToProvider` 把适配器桥接成 Plein 的 Provider；平台目录里只保留宿主侧的设置表单、密钥清单、连接检查、远端模型列表和限流等。模型目录与弃用状态以 modelbay 声明为准，文件产物统一为 Node `Buffer`。对话请求一律不重试。

SDK 新增了两个字段：`testScope` 用来标出「只检查本地配置」，`credentialAlternatives` 用来表达豆包的新旧两种鉴权方式；只有某一组凭据填完整时，目录里的 `configured` 才为真。宿主发送取消请求时使用独立的 10 秒信号，避免已取消的生成请求把远端取消请求也一起拦下。

## 能力边界

- 生成视频节点的模式由用户在生成器里指定：文生视频、图生视频（第 1 张图作首帧）、仅尾帧（1 张图作结束画面）、首尾帧（第 1、2 张图）、多模态参考（按类型送入图片、视频和音频）。连入图片按参考槽位的明确顺序编号；移动上游节点不会改变顺序，拖动缩略图或点击前移/后移才会重排。替换保留原槽位，点击缩略图可以预览。旧画布首次迁移时按原来的空间顺序固化一次。图片数和模式对不上时提交前拦下。视频提示词里 `@` 资产卡时，只有多模态参考模式会把参考图并入，其他模式不送入参考图并给出提示。`@` 引用只解析名称、选择参考图；最终提示词正文直接写平台编号（图片节点「图N」、MiniMax 视频「图片N」、其余视频「@imageN」），资产卡按平台写法绑定编号（见下文），并在提示词最前面自动生成「素材说明」。它不自动追加资产卡、角色档案或场景视角的文字设定；需要使用的设定请明确写入提示词或连入文本。已失效的残留绑定会被忽略并列入「未送入」，不阻断生成。参考图上限：Seedance 2.6 / 2.5 为 30 张，2.0 系列为 9 张，万相为 10 张，MiniMax H3 为 9 张。「生成音频」是通用开关：Seedance 传 `generate_audio`，万相传 `audio`，MiniMax H3 不支持（隐藏）。生成数量按条数并行提交。
- MiniMax H3 使用 V2：H3 为 4–15 整数秒、768P / 2K；H3-Max 为 5–15 秒、480P / 768P。首尾帧与参考素材互斥，V2 不支持 seed。此适配器支持图片、视频与音频参考，分别按官方类型和用途提交，本地素材经宿主读取和编码。M2.7 对话仅支持纯文本；当前 MiniMax 对话适配器不支持强制 JSON Schema。
- MiniMax 图片仅支持单张人物参考图；MiniMax 配音不支持自由语气指令，可通过 `extra.emotion` 指定官方情绪，或使用豆包语音。
- Music 3.0 自 2026-08-20 起不再向新用户开放，仅历史付费用户可用（免费版已停服）；本机账号属新用户，2026-10-12 实测返回 HTTP 410，所以目录不把它当默认模型，只保留旧画布引用。Seed Audio 的目标时长写入提示词，属于软约束。豆包返回内嵌音频，暂不支持仅返回 URL 的音频产物。
- 百炼 Wan 3.0 的本地参考素材通过官方上传凭证上传 OSS，再交给生成接口。局部重绘（`image.edit`）用万相通用图像编辑 `wanx2.1-imageedit` 的 `description_edit_with_mask`：原图和蒙版（黑底白区，与原图同尺寸）同样走 OSS 上传，异步任务；目前只有它原生支持蒙版，方舟和 MiniMax 不声明这项能力，界面不会用整图重绘或裁切贴回冒充。还没做真实平台验收。千问配音当前只接入 `qwen3-tts-flash`，不支持自然语言语气指令，单次文本最多 600 字符。已下线的 `qwen3-tts-instruct-flash` 作为弃用条目保留给旧画布引用，新节点提交时在本地拒绝；不自动替换模型。Qwen-Audio-TTS 使用独立的 `SpeechSynthesizer` 协议，当前尚未接入。对话 JSON Schema 以 JSON mode + 提示词表达，当前不保证强制符合 Schema。
- 方舟支持本地图片和音频编码为 data URL；本地视频参考仍需平台素材库上传，当前不声明这项能力，界面会在提交前阻断并提示使用支持本地视频的其他模型。Seedream 的画幅映射为对应模型支持的尺寸；Lite 支持组图，但已停止新购，官方计划于 2026-11-24 14:00（UTC+8）关停 `doubao-seedream-5-0-260128` / `doubao-seedream-5-0-lite-260128`；目录保留现有接入并显示迁移提示。Pro / Flash 只支持单图，不能直接替代组图能力。Seedream 5 不支持 seed。
- MiniMax / 方舟仅对排队任务尝试远端取消；运行中任务无法由此接口取消。取消前查询状态，避免对已完成任务调用兼具删除语义的接口。百炼取消受官方排队状态限制。
- 不自动重试生成 POST；网络断开或缺少 task ID 时不得假定提交失败。Plein 会把平台返回的异步任务编号记在本机数据库里，重启后对已记录、还在等待的任务继续查询；机制已有源码实现，真实平台跨进程恢复仍需端到端验收。
- 提交后没收到回应时任务显示为「平台暂时没回结果」（内部状态 `submit_unknown`）。内置真实平台都没有声明按幂等键查询（`lookup`）或幂等提交（`idempotent`），这时只能在任务面板人工核查：在「高级选项」里填平台控制台里查到的任务 ID 接着取结果，或确认未受理后重新提交（可能重复计费）。mock 平台实现了 `lookup`，用来测试自动核查。
- 平台已生成、下载或保存失败时，调用记录留着结果（内嵌字节 16 MB 以内）或远端任务 ID，任务面板的按钮叫「重新获取」（只有「平台暂时没回结果」才叫「再查一次」）；结果地址返回 401 / 403 / 404 / 410 时先重新查询平台拿新地址，平台不支持查询时如实提示无法取回。
- `audio.transcribe` 和 `audio.sfx` 已有专门的识别 / 音效节点，音效可从分镜展开并接入序列；实时语音尚未接入。

## 音色设计与声音复刻

资产库「音色」提供三个独立入口：音色设计、上传声音复刻、登记已有音色。前两项调用平台，登记只保存已有音色 ID。音色只能用于同一家平台的配音模型，在角色卡和配音节点中选择；从 Plein 删除记录不会删除平台音色。

- **豆包音色设计**：`POST /api/v3/tts/voice_design`，使用控制台购买的 `S_` 槽位，文字描述最多 200 字、试听文本最多 300 字；可上传 10 MB 以内的角色图片，文字与图片同时提供时图片优先。设计结果通过同一个 `/api/v3/tts/get_voice` 查询，2、4 可合成，3 失败。
- **MiniMax 音色设计**：`POST /v1/voice_design`，发送 `prompt`、`preview_text` 和宿主生成的 `voice_id`，不上传复刻样本。试听文本最多 500 字，返回的 `trial_audio` 按 hex 解码保存；音色描述的 2000 字上限是 Plein 本地限制。
- **豆包声音复刻**：`POST /api/v3/tts/voice_clone`，`audio.data` 为 Base64，`extra_params` 为对象。支持预付费 `S_` 槽位及后付费 `custom_speaker_id`；后者 ID 可自动生成，首次正式合成会转正计费，转正后不能重新复刻，未正式合成的音色 7 天后删除。登记已有音色不会验证资源版本；合成时可明确选择 `seed-icl-1.0` 或 `seed-icl-2.0`，旧配置仍默认使用 2.0，需与平台音色所属资源一致。WAV / MP3 / OGG / M4A / AAC 样本不超过 10 MB；官方 V3 参数文档未明确最低时长，2.0 最佳实践建议 14–30 秒以改善效果。Plein 不按建议时长拦截短样本，最终是否接受以平台响应为准。
- **MiniMax 声音复刻**：先 multipart `/v1/files/upload`（`purpose=voice_clone`），再 `/v1/voice_clone`。主样本要求 MP3 / M4A / WAV、10 秒至 5 分钟、20 MB 以内。可选增强参考是另外一段小于 8 秒的音频，用 `purpose=prompt_audio` 上传，搭配对应文字放入 `clone_prompt`；不能混用主样本和增强参考的时长要求。实名认证后才能使用，复刻音色 7 天未正式调用会被删除。可选试听文本最多 1000 字，同时传入 `speech-2.8-hd` 试听模型。

两家的降噪和音量归一化都可选，Plein 默认关闭，干净样本不强制处理。豆包映射为 `enable_audio_denoise`、`disable_volume_normalization`（反向布尔值）；MiniMax 映射为 `need_noise_reduction`、`need_volume_normalization`。试听合成可能计费；不会为了激活音色而自动调用正式合成。

SDK 分别通过可选的 `voiceClone` 和 `voiceDesign` 暴露能力，目录只传表单所需的描述字段。创建请求用 `mode` 明确区分流程；旧请求不传 `mode` 时兼容原有的样本 / 登记判断。音色来源和试听资产存入原有 JSON 数据列，无需数据库迁移。平台返回的试听保存在本地资产库，界面不自动播放；保存试听失败仍保留已创建音色，豆包可手动刷新重新取试听。提交结果未知时保留创建使用的音色 ID 并标为待核查，不自动重新提交。

2026-10-26 重新核对的官方契约：[豆包设计](https://docs.volcengine.com/docs/DoubaoVoice/SoundDesignAPI?lang=zh)、[豆包复刻 V3](https://docs.volcengine.com/docs/DoubaoVoice/SoundReplicaAPI-V3?lang=zh)、[豆包最佳实践](https://docs.volcengine.com/docs/DoubaoVoice/SoundReplication20BestPractices?lang=zh)、[MiniMax 设计](https://platform.minimax.cn/docs/api-reference/voice-design-design)、[MiniMax 复刻](https://platform.minimax.cn/docs/api-reference/voice-cloning-clone)、[MiniMax 文件上传](https://platform.minimax.cn/docs/api-reference/file-management-upload)。本地契约及浏览器验证不代表本轮云端付费创建验收。

## 验证与官方来源

2026-10-24 按四个平台的官方正文核对了当前接入范围：移除百炼已下线的 instruct 模型和语气字段，方舟尾帧改为 JPEG MIME，并注明 Seedream Lite 下线日期。逐平台的端点与请求结构见[平台协议映射](../dev/provider-protocols.md)。

契约测试用模拟的 HTTP 响应，覆盖节点参数映射、二进制素材和音频、业务错误、任务状态、取消和权限清单；宿主集成测试检查插件目录、默认禁用状态、鉴权配置与取消信号。这些测试证明不了账号有没有模型权限，也证明不了云端的实际生成效果。

2026-10-12，经用户授权，迁入本机 MCP 共享环境中的密钥，并进行了一轮云端生成实测。配置保存在被 Git 忽略的 `data/providers.json`（权限 600）；每次调用的回执、生成成功的资产和账号权限限制，记在本机的 `data/provider-smoke-2026-10-12.json`。真实响应暴露出的几处问题都已兼容：豆包结束包里的 `data:null`、百炼 OSS 音频需要从 HTTP 改走 HTTPS 下载，以及 MiniMax 图片的 OSS 域名。

- MiniMax：[对话](https://platform.minimax.cn/docs/api-reference/text-chat-openai)、[图片](https://platform.minimax.cn/docs/api-reference/image-generation-t2i)、[H3 V2](https://platform.minimax.cn/docs/api-reference/video-generation-v2-create)、[配音](https://platform.minimax.cn/docs/api-reference/speech-t2a-http)、[音乐](https://platform.minimax.cn/docs/api-reference/music-generation)。
- 豆包：[HTTP 配音](https://docs.volcengine.com/docs/DoubaoVoice/unidirectional-streaming-text-to-speech-http?lang=zh)、[Seed Audio](https://docs.volcengine.com/docs/DoubaoVoice/audio-generation-http?lang=zh)、[极速识别](https://www.volcengine.com/docs/6561/1631584?lang=zh)。
- 百炼：[Qwen Image](https://help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference)、[Wan 3.0](https://help.aliyun.com/zh/model-studio/wan3-video-generation-api-reference)、[通用图像编辑](https://help.aliyun.com/zh/model-studio/wanx-image-edit)、[Qwen TTS](https://help.aliyun.com/zh/model-studio/qwen-tts-api)、[异步任务](https://help.aliyun.com/zh/model-studio/manage-asynchronous-tasks)。
- 方舟：[模型列表](https://docs.volcengine.com/docs/ark/model-list?lang=zh)、[图片](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh)、[视频](https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh)。

## 图片精修与多模态参考

“图片精修”使用独立的 `image.process` 能力。百炼万相 `wanx2.1-imageedit` 支持原生 `super_resolution` 与 `expand`，方舟 Seedream Pro / Flash 支持 `layer_decomposition` 拆出透明 PNG 候选。不同模型只显示实际支持的操作；原始素材和旧候选保留。局部重绘仍使用 `image.edit` 蒙版合同。

视频生成的“多模态参考”模式可接图片、视频和音频。MiniMax H3 系列和百炼万相接入本地视频 / 音频；方舟的本地视频先上传到私有存储桶（火山引擎 TOS、阿里云 OSS、腾讯云 COS，或 RustFS 等自建 S3 兼容存储），再交给方舟限时签名 URL，图片与音频仍使用 Base64。方舟视频参考需要额外配置存储，缺少配置时阻断，不发送视频 Base64。图片、视频、音频均在生成前展示实际输入，模型不支持、数量/格式/尺寸/时长超限会阻断。各模型限制不同，不用一个平台的约束替代另一个平台。

本轮按公开接口实现并通过模拟 HTTP 契约测试，未据此宣称所有账户权限、透明边缘质量、扩图自然度或声画参考效果已经真实平台验收。

MiniMax H3 / H3-Max 的首帧、仅尾帧、首尾帧图片与参考图片使用相同的格式、大小、尺寸和宽高比检查：JPEG / PNG / WEBP / HEIC / HEIF，单张不超过 30 MB，宽高 256–5760 像素，宽高比 0.4–2.5。首尾帧模式不能混入参考图片、视频或音频。参考视频仅支持 MP4 / MOV，H.264 / H.265 视频流、AAC / MP3 音轨（允许无音轨），帧率 23.976–60 fps；编码与帧率由宿主从原文件探测，无法读取时提交前阻断，请检查 ffprobe 和素材完整性。视频最多 3 段、单段不超过 50 MB；音频仅支持 WAV / MP3，最多 3 段、单段不超过 15 MB。视频和音频均须每段 2–15 秒，且各类总时长分别不超过 15 秒；参考图片最多 9 张。素材经 Base64 编码后仍受总请求体 64 MB 限制。

### MiniMax 与火山方舟参考模式对齐

| 模型                       | 参考图 | 参考视频 | 参考音频 | 单独音频参考     | 输出                 |
| -------------------------- | ------ | -------- | -------- | ---------------- | -------------------- |
| H3                         | 9 张   | 3 段     | 3 段     | 支持             | 4–15 秒，768P / 2K   |
| H3-Highspeed               | 9 张   | 3 段     | 3 段     | 支持             | 4–15 秒，768P        |
| H3-Lite                    | 9 张   | 3 段     | 3 段     | 支持             | 4–15 秒，480P / 768P |
| H3-Max                     | 9 张   | 3 段     | 3 段     | 支持             | 5–15 秒，480P / 768P |
| Seedance 2.0 / Fast / Mini | 9 张   | 3 段     | 3 段     | 需搭配图片或视频 | 4–15 秒              |
| Seedance 2.5               | 30 张  | 10 段    | 10 段    | 支持             | 4–30 秒              |

H3 系列开放 21:9；参考模式可选智能画幅，Lite 参考模式与全部 H3 文生视频仍须具体画幅。MiniMax 始终要求非空提示词；Seedance 有首帧或参考素材时允许留空。模型目录只声明接口能力，不代表账号已开通。

参考输入按图片、视频、音频分组，各类从 1 编号。点击素材下方的 `@image1` / `@video1` / `@audio1` 可将编号插入提示词；也支持手写 `@图片1` / `@视频1` / `@音频1`。编号指当前同类输入槽位，重排会改变该槽位对应的素材；替换保留槽位。引用越界时前后端阻断。这些编号不参与画布元素的同名匹配。

`@角色名`、`@场景名`、名称绑定和旧的 `@imageN` 共用同一份编号。编号字符串一律取自 modelbay 的标签函数，随 modelbay 升级自动变化；plein 只负责措辞。编号在每次预览和执行前按最终送入顺序重建，不写回画布原文。元素已删除、或既没连线也没被 `@` 的残留绑定会被忽略并列入「未送入」，不阻断生成；素材还在但对不上时仍会阻断，提醒重新选择。

#### 素材说明与资产卡绑定写法

参考模式（图片多参考、视频多模态参考）下，服务端把一段「素材说明」放在最终提示词最前面，逐条写「编号：作用」。作用来自素材语义：`@` 或连线的角色、场景、道具、风格卡，特效卡（运镜与动作参考视频），配音与配乐节点的音频。同一张卡的多张图合并为一行（同一角色的多张图是一个主体，不会变成多个人）。没有语义的普通图片、视频、音频不生成说明行，也不替用户猜用法。用户正文里编号后紧跟「是 / 为 / 作为 / 定义为 / 冒号 / 中的」的，视为已写明作用，不重复。说明段在准备输入时写入提示词，因此「实际输入」预览、缓存键和发给平台的文本是同一份。

| 平台                 | 说明段写法                                         | 正文里的资产卡                    |
| -------------------- | -------------------------------------------------- | --------------------------------- |
| 火山方舟（Seedance） | 中文作用行：角色外貌、场景环境、道具外观、运镜参考 | 「名字@编号」简写，多图时列出全部 |
| MiniMax H3           | 英文职责行 `Image 1: character reference for ...`  | 只留名字，对应关系在职责行里      |
| 万相（r2v）          | 中文作用行，每份素材只含单个角色                   | 直接称编号（图1、视频1）          |
| 图片多参考           | 开头一句「图1是人物「林夏」，图2是场景「天台」」   | 「名字（编号）」                  |

Seedance 2.5 的编辑 / 延长任务（参考任务选「编辑参考视频」「延长参考视频」）里，说明段和自动文本直接称「视频1」，不写「参考」字样，待处理的视频写成「待编辑的视频」「待延长的视频」。

提示词长度只在「实际输入」里给软提示，不拦截：方舟中文提示词不超过 500 字、英文不超过 1000 词，计入自动生成的说明段；MiniMax H3 为 7000 字符，万相及其他模型按声明的 `promptMaxLength` 硬检查。

#### 提示词改写

「优化」改写按「主体 + 动作 + 场景 + 光影 + 运镜 + 风格 + 画质 + 约束」补全，约束写成正向表述，正文里的素材编号（图1、视频1、Image 1）原样保留。目标是 MiniMax H3 且为多模态参考时，改写自动改用 H3 的六段结构（`subject_definitions`、`summary`、`retention_analysis`、`detailed_description`、`overall_soundscape`、`non_diegetic_music`）；接口的 `structure` 参数可强制 `default` 或 `h3`。

#### 火山视频参考的存储配置

在「设置 → 模型平台 → 火山方舟」（用 Agent Plan 时在「火山方舟 Agent Plan」里单独填写）选择视频参考存储，填写桶、地域，以及存储 Access Key / Secret Key。密钥仅进入平台配置，不写入画布或提示词；密钥须能对该私有桶的 `plein/video-references/` 前缀执行 PutObject / GetObject。普通文字、图片和音频参考不需要存储配置。

| 存储选项     | 需要填写                                    | 地域示例                     | 说明                                                                 |
| ------------ | ------------------------------------------- | ---------------------------- | -------------------------------------------------------------------- |
| 火山引擎 TOS | 桶、地域                                    | `cn-beijing`                 | 官方 SDK 签名                                                        |
| 阿里云 OSS   | 桶、地域                                    | `cn-hangzhou`（不带 `oss-`） | 地址自动拼成 `https://s3.oss-<地域>.aliyuncs.com`，虚拟主机风格      |
| 腾讯云 COS   | 桶（带 APPID，如 `plein-1250000000`）、地域 | `ap-guangzhou`               | 地址自动拼成 `https://cos.<地域>.myqcloud.com`，虚拟主机风格         |
| 自建 S3 兼容 | 地址、桶、地域，按需开路径式访问            | 一般为 `us-east-1`           | RustFS、SeaweedFS、Garage、MinIO 等；RustFS / MinIO 通常开路径式访问 |

自建服务的地址必须是 https、不带路径，而且方舟要能从公网访问：参考视频由方舟从这个地址下载，内网或本机的服务即使上传成功，生成也会失败。宿主只额外放行上传会用到的那一个主机（虚拟主机风格是 `<桶>.<地址主机>`，路径风格是地址本身）。MinIO 社区版已于 2026 年归档、不再维护，新部署建议选 RustFS 等仍在维护的项目。OSS、COS 和自建服务都走 AWS SigV4 预签名，尚待用真实桶验收。

本地原件经宿主鉴权读取和 ffprobe 检查后，上传到 `plein/video-references/<内容 SHA-256>.mp4`（或 `.mov`）；同一内容复用对象键。TOS 使用官方 SDK 在本地签名，S3 兼容存储使用 AWS SigV4 查询串预签名（只签 host，负载声明为 `UNSIGNED-PAYLOAD`）；上传仍经过宿主网络权限和取消信号。上传签名有效期 15 分钟，生成请求内的读取签名有效期 7 天，以覆盖排队；不要求开放桶公共读。上传失败明确记录为生成尚未提交；生成受理后的恢复仍保留远端任务 ID，不重复提交。

签名到期不会删除对象。建议由桶生命周期清理 `plein/video-references/`，保留时间需覆盖七天签名及生成窗口；Plein 不创建桶、不更改桶权限或生命周期，也不会在生成受理后立即删除参考视频。

方舟参考视频支持 MP4 / MOV，H.264 / H.265，24–60 fps；单个文件不超过 200 MB，宽高 300–6000 像素、宽高比 0.4–2.5，总像素 407696–8295044。音轨须为 AAC / MP3，MOV 另支持 PCM，可无音轨。2.0 系列视频与音频各类总时长分别不超过 15 秒；2.5 分别不超过 30 秒，每段至少 2 秒。视频传 URL，避免因 Base64 膨胀触发 64 MB 请求限制；图片和音频仍受该总请求限制。

#### Seedance 2.5 参考任务

「参数 → 更多参数 → 参考任务」支持自动判断、生成新视频、编辑参考视频、延长参考视频。编辑与延长必须有参考视频。编辑自动使用智能画幅、保持原视频时长（接口 `ratio=adaptive`、`duration=-1`），参考视频至少 4 秒；延长自动使用智能画幅。其余任务可启用「自动时长」，由模型决定时长。自动控制的时长、画幅不再显示为可手动修改的字段。提示词仍需表达对应编辑或延长意图，最终任务识别和限制以平台响应为准。

官方契约：[MiniMax H3 V2](https://platform.minimax.io/docs/api-reference/video-generation-v2-create)、[Seedance 创建任务](https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh)、[Seedance 2.5 任务约束](https://docs.volcengine.com/docs/ark/seedance-2-5?lang=zh)、[TOS 官方 SDK](https://github.com/volcengine/ve-tos-js-sdk)。本轮验证范围和回执见 [多模态参考验收记录](../video-reference-alignment.md)。

## 兼容对话渠道

在「设置 → 模型平台 → 兼容对话渠道」填写完整 Base URL（包含 `/v1` 等协议前缀）、API Key 和渠道上的实际模型 ID，保存后启用。当前提供一个配置槽，仅接入 Chat Completions 对话；不自动拉取模型，不提供通用生图、视频或音频。API Key 必填，保存在本机平台密钥配置中，不进入画布。

图片输入、工具调用和结构化输出必须按渠道实际能力显式勾选或选择，不根据模型名称推断。默认只有普通文本；结构化输出可选 `json_object`（JSON mode 与本地 Schema 校验）或 `json_schema`（向渠道发送 Schema），具体执行能力仍以渠道为准。未声明的图片、工具或结构化输入在提交前阻断，内置智能体需要显式启用工具调用。

远端地址必须使用 HTTPS 和域名；本机服务允许 `http://localhost:<端口>/...`，当前不接受 IP 地址。Base URL 不得包含用户名、密码、查询参数或片段。宿主只允许配置的精确 origin（协议、主机和端口），重定向逐跳检查；跨 origin 重定向在发送前阻断，不将 API Key 转发到另一个渠道。

「检查配置」只验证本机填写项，不联网、不生成、不计费，也不表示远端鉴权、模型权限或余额已经通过。实际生成继续走既有任务记录与提交未知规则，不自动重试生成 POST。接入真实渠道前应先单独验证一个小请求，不能用配置检查替代模型能力验收。

修改地址、实际模型或能力声明会生成新的模型引用；旧节点需要重新选择模型，旧任务不能把原引用当成新渠道重提。在途调用保留开始时的地址、设置和密钥快照。模型引用包含非密钥配置摘要，密钥轮换不改变模型身份；这是单配置槽，不支持同时保存多个渠道或对旧渠道进行远端任务查询恢复。

模型菜单按已实现的输入模式禁用不支持的选项；例如方舟和万相不开放仅尾帧，服务端预览也会阻断。MiniMax 首帧 / 尾帧以及 Seedance 2.5 首帧 / 首尾帧自动跟随输入画幅。存在角色等软引用时，素材编号与搭配限制由服务端根据最终展开的素材校验，避免用尚未展开的图片数量误拦。

## OpenAI 官方 API

在「设置 → 模型平台 → OpenAI」填写官方 API Key，保存并启用，无需填写 Base URL。密钥保存在本机平台配置中，不进入画布。「测试连接」调用只读的 `GET https://api.openai.com/v1/models`，验证网络和鉴权，不生成内容；这不能代替具体模型的权限、余额与实际生成验证。

对话目录提供 `gpt-6.1-sol`、`gpt-6-astra`、`gpt-6.1-terra`、`gpt-6-luna`，使用 Responses API，支持图片输入、流式文本、工具调用和 JSON Schema 输出，可用于内置 Agent。思考强度可选 low / medium / high；不发送普通文本节点的温度参数。请求使用 `store=false`，工具续轮的加密思考只随同模型历史回传。

图片目录提供 `gpt-image-2.5-sunburst` 和 `gpt-image-2.5-flare`。无参考图调用 Images Generations，有参考图调用 Images Edits；单次 1–10 张，最多 16 张参考图，提示词最多 32000 字符。支持自动、1:1、3:2、2:3、16:9、9:16 画幅，PNG / JPEG / WebP、画质和透明背景；透明背景须使用 PNG 或 WebP。当前不提供分辨率档位与 seed。单张输入在 Plein 内限制为 14 MiB，以满足 JSON Data URL 的大小约束。

局部重绘将 Plein 的白色编辑区域转换成 OpenAI 的透明区域，并将原图与蒙版统一为同尺寸 PNG。蒙版是模型的编辑引导，不能保证边界和未选区域逐像素保持原样。

「刷新模型列表」展示账号返回的 ID；官方列表不包含完整能力信息，目录外条目仅展示，不自动开放生成。首批接入不含 OpenAI 视频、语音与实时音频。生成 POST 不自动重试；断流、缺失结束事件或无有效图片结果时保留提交未知状态。

官方契约：[Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)、[图像生成与编辑](https://developers.openai.com/api/docs/guides/image-generation)。本地契约测试通过不代表已经使用真实 Key 完成云端验收。
