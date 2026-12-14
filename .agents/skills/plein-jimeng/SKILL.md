---
name: plein-jimeng
description: 在 Codex 中用 agy 写短剧文本、OpenAI MCP 生成参考图、Plein MCP 管理候选并同步到即梦视频草稿。用于从创意开始制作、续作、换图、装配或回收镜头。
---

# Plein 与即梦创作

按用户要求的阶段执行。只用本地文件、MCP 和官方 CLI。未授权时告知缺少哪个平台的登录，不自动打开网页。确认当前 Plein MCP 提供下列工具，所有调用固定同一个 `canvas_id`。一个画布对应一个目录，续作先读 `get_production_status`，新项目可用 `create_project` 返回的画布。

## 写作与分镜

在用户选择的创作目录中使用 `agy --print` 生成文本。给 agy 原始需求、已有设定和所需文件格式，只让它生产文本。可用 `--json-schema` 约束输出并由 Codex 写入对应 Markdown。遵循即梦短剧官方模板，保留已有定稿。

- `story/setting.md`、`story/outline.md`、`story/E01.md` 分别存放设定、大纲和剧本。
- `cast/林晚.md` 用 `## 设定` 记人物信息，`## 默认` 等每个造型小节正文为一条图片提示词。场景、道具和需要单独绘制的分镜参考图也用这个结构。
- `shots/E01.md` 保留段号、整数秒数、参考声明和正文。别名区分大小写，多张图按出场顺序列出。例如

```markdown
| 段 | 时长 |
| --- | --- |
| S01 | 5s |

<!-- 生成参考
S01
林晚=file:cast/林晚.默认.png
车站=node:cast/车站.雨夜
-->

## S01

{{林晚}} 站在 {{车站}} 的雨棚下。镜头缓慢推近，她听到脚步声，转身。
```

调用 `import_creation_workspace`，传 `path` 绝对目录。重复调用即可增量导入。先核对 `conflicts` 和 `removed`，不要把已移除或有冲突的条目当作待生成任务。

## 绘图和选片

1. 用 `get_generation_inputs` 读 `cast/林晚.默认` 等 key。按用户授权范围调用 OpenAI MCP 的 `generate_image`，用 `out_dir` 保存原件。要沿用参考图时，用 `download_asset(id, save_to)` 导出 Plein 选中的图到新路径，作为 `images` 输入。
2. 首张图可以保存成 `cast/林晚.默认.png` 后重新导入。多候选放在单独的候选目录，使用 `attach_external_results` 的 `items` 传入每个文件的 key、path、revision。图像模型、提示词、参考图 ID 与文件路径记录在创作目录的制作笔记里。旧选片会保留，核对 selected。
3. 对每个视频 key（如 `E01/S01`）重新读输入，确认 issues 为空、参考图及顺序正确。采用图变更会改变镜头 revision。

## 装配和回收

通过 `external_canvas_projects` 核对目标。短剧用 `jimeng-novel` 和空间 ID/项目 ID，全能画布用 `jimeng-canvas` 和项目 UUID。按目标 CLI 的模型目录选 model、ratio。使用 `external_canvas_assemble` 传 provider、target、model、ratio 和最多 16 个 {key, revision}。已有的外部写入授权覆盖本次操作时，按 MCP 确认协议继续。记录每项 remoteId，逐个检查 error。出现不一致先回读远端，不盲目重建。

默认交付可运行的草稿。用户明确要求生成视频时，使用对应官方 CLI 按镜头报价并在获准额度内运行。短剧用 `credit estimate`、`node run`、`node result`，全能画布用 `node quote`、`node run`、`node show`。提交状态未知时先核对原任务。通过 `external_canvas_media_list` 找到相应 remoteId 的结果，再用 `external_canvas_media_import` 回填，或将短剧视频保存为 `out/E01/S01.mp4` 后增量导入。
