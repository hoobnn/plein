# 创作预设的设计依据

用户操作见[管理创作预设](../guide/creation-review.md#管理创作预设)。以下资料用于设计分工、筛选参数和校对内置文案。

## 画面与表演

- [万相图片提示词](https://help.aliyun.com/zh/model-studio/text-to-image-prompt)、[万相视频提示词](https://help.aliyun.com/zh/model-studio/text-to-video-prompt)和 [Runway 图生视频指南](https://help.runwayml.com/hc/en-us/articles/48324313115155-Image-to-Video-Prompting-Guide)分别讨论静态画面和运动。人物动作拆成首帧可见的姿态与视频的单一连续动作。画面方向、主体和运镜各自描述，真实参考编号和时码由作品决定。
- [Adobe 构图](https://lightroom.adobe.com/academy/principles/composition/off-center)与[光影](https://www.adobe.com/creativecloud/photography/hub/guides/shadow-photography-camera-settings.html)提供可观察的取景和照明线索。构图写主体位置、前后景与视线落点。天气写能见度、表面变化，时间写光位、影长与天色。
- 美国电影艺术与科学学院的[美术指导教材](https://www.oscars.org/sites/oscars/files/complete_art_direction_activities_guide.pdf)和[服装设计教材](https://www.oscars.org/sites/oscars/files/teachersguide-costumedesign-2015.pdf)讨论空间、材质、角色与历史背景。年代用建筑和器物提示，服装保留廓形和面料细节，材质通过反光、纹理、边缘体现。
- GitHub 上的 [DirectorSKILL](https://github.com/wuwangzhang1216/DirectorSKILL) 与 [cinematic-storyboard-director](https://github.com/YuuZhen/cinematic-storyboard-director) 将镜头几何、光源和动作连续性分开检查。内置项一次表达一个选择，避免预设互相指定冲突的机位或风格。

## 参数与兼容性

- [Veo 负面提示词](https://docs.cloud.google.com/gemini/platform/models/video/video-gen-prompt-guide)和[千问图像接口](https://help.aliyun.com/zh/model-studio/qwen-image-edit-api)说明独立字段的用法。[Runway Gen-4](https://help.runwayml.com/hc/en-us/articles/39789879462419-Gen-4-Video-Prompting-Guide)建议用肯定句描述期望结果。Plein 检查所选模型的参数声明，支持时合并手填清单，否则仅使用专门编写的正向描述。排除示例图仅用于预览。
- [ElevenLabs 声音设计](https://elevenlabs.io/docs/eleven-creative/voices/voice-design/)、[微软语音控制](https://learn.microsoft.com/en-us/azure/cognitive-services/speech-service/speech-synthesis-markup-voice)和[百炼音色能力表](https://help.aliyun.com/zh/model-studio/cosyvoice-voice-list)分别涉及语气、速度和指令限制。预设不改音色或台词。服务端按模型声明适配语速、自由指令和备用情绪，保留手动调整。
- [Adobe 剪切](https://www.adobe.com/creativecloud/video/post-production/cuts-in-film)、[转场余量](https://helpx.adobe.com/premiere/desktop/add-video-effects/apply-video-transitions/video-transitions-using-clip-handles.html)、[Remotion 转场交叠](https://www.remotion.dev/docs/transitions/transitionseries)和 [vertical-video-editing-skills](https://github.com/nopefallacy/vertical-video-editing-skills)强调动作落点、台词间隔和相邻素材长度。拆镜用目标镜长，剪辑用倍速和对白间隔，转场沿用序列原有的可用时长计算。
- [Lightroom 创建预设](https://helpx.adobe.com/lightroom/web/edit-photos/use-presets/create-new-presets.html)允许勾选要保存的参数。Plein 只套用选中且适用于当前入口的项目，保留未选字段、正文和手动连线。

## 维护

- 新增内置项时保持已有 id 稳定。结构校验在 `packages/nodes/src/creativePresets.ts`，可选参数和快照在 `creativeControls.ts`，内置文案在 `productionPresets.ts`。
- 组合在账号目录中引用单项 id，禁止嵌套。套用时展开为作品快照。图片通过专用预设接口保存，作品中的图片路径需同时覆盖导入导出和引用检查。
- 实际输入、费用检查、缓存和执行共用 `apps/server/src/runs/run-inputs.ts` 的准备结果。检查模型适配时使用 `preview.test.ts`，跨页面回归见 `e2e/creative-presets.spec.ts`。
