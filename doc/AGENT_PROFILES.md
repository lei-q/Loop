# LOOP 单主 Agent 与提示词维护

LOOP 在一段对话中只使用一个决策主体。主对话理解用户的决定，选择技能和工具，核实回执并交付。研究、内容、视觉、运营、数据和分发共享这段上下文。手机引擎、用户配置的电脑执行工具、账号复盘和调度器继续各自工作。它们不负责替主对话推断新的委托。

## 改动入口

| 改什么 | 权威来源 | 验证方式 |
| --- | --- | --- |
| 常驻身份、权限与目标模式 | [core.ts](../agent/prompts/core.ts) | 单主 Agent 测试中的两种对话入口 |
| 通用决策、手机执行终点 | [decision-making.ts](../shared/decision-making.ts) | 对话、手机和引擎测试 |
| 模式、初始工具 | [chat-context.ts](../agent/planner/chat-context.ts)、[modes.ts](../agent/prompts/modes.ts) | 对照 load_capabilities 前后的工具集合 |
| 业务规则、回执、帖子格式及输出协议 | [modules.ts](../agent/prompts/modules.ts)、[assemble.ts](../agent/prompts/assemble.ts) | 查看每轮实际装配清单 |
| 技能协作与创作确认 | [coordination.ts](../agent/prompts/coordination.ts)、[选择条件](../agent/skills/skill-coordination.ts) | 手选、多轮确认、禁用技能 |
| 电脑任务环境、视频路由 | [capabilities.ts](../agent/computer/capabilities.ts)、[宿主探测](../src-tauri/src/computer_task_cmds.rs) | 配置缺失、工具版本与只读任务 |
| Codex 指令、渲染和回执 | [computer.ts](../agent/prompts/computer.ts)、[motion.ts](../agent/computer/codex/motion.ts)、[task.ts](../agent/computer/codex/task.ts) | 本机视频离线回放 |
| 手机动作与核验、用户答复分类 | [phone.ts](../agent/prompts/phone.ts)、[decision.ts](../agent/prompts/decision.ts) | 手机操作与暂停恢复回放 |
| 账号复盘、内容和业务写作 | [review.ts](../agent/prompts/review.ts)、[operations.ts](../agent/prompts/operations.ts) | 只读复盘、目标变更与来源校验 |
| 摘要、记忆整理 | [reflection.ts](../agent/prompts/reflection.ts) | 用户、账号和项目作用域 |
| 独立手机引擎中的规划、验收、复盘与整理 | [引擎提示词](../engine/src/prompts.ts) | engine 包测试和握手 |
| 方法、平台规则、操作手册及流程 | [技能目录](../skills/) | 内置技能解析、运行回放及版本追踪 |

## 如何添加能力

1. 通用行为放在核心规则，一类工作的专业方法放在对应的 SKILL.md。描述写清使用场景、主要产出和容易混淆的例外。命令参数与限制由工具定义和宿主校验维护，避免在主提示里复制参数表。
2. 内置方法沿用 operations、platforms、execution、learning 等目录，其 ID 为分组名加文件夹名。通用与旧版 ai 技能保留原 ID。用户手选的正文仅加载一次，其他技能先提供目录，再用 use_skill 和 skill_file 读取。手机 YAML 流程仍由 run_skill 运行，开放目标使用 phone_task。
3. 模式和组件只影响初始说明与工具，不改变授权。pi 使用纯文本与工具，AI SDK 使用 JSON。两个入口通过 assemble 装配，按需补载缺失的模块。CHAT_SYSTEM 和 CHAT_SYSTEM_PI 是完整参考快照，不能代表每轮真实输入。
4. [离线调试台](../agent/eval/console/inventory.ts) 汇总各入口的模板与技能摘要。对话轨迹记录实际装配的模块 ID、内容版本、初始或补载阶段、字符数和技能调用状态。不能把技能出现、工具调用或任务登记当成业务完成证据。
5. 新能力应附正常使用、误触发、权限受限和失败恢复用例。改共用执行规则后重新构建两个独立程序。改手机 JSON-RPC 协议时同步宿主和引擎并补两侧测试。

## 状态与持续经营

- 当前用户、账号、项目和手机操作经验分开保存。任务回执留在原话题，包含任务编号、对象、状态、时间和截短的证据。只把有依据的长期偏好和事实写入对应记忆。账号研究记录假设、反例、适用条件与下次复核时间。
- 首次咨询长期方案只交付方案。明确委托或有效计划到期时，按需使用 [持续经营](../skills/conversation/operations/ongoing-operations/SKILL.md)。主对话和后台复盘共用 operatingPlan 投影，读取目标、版本、基线、节奏、上次采集和下次检查。计划暂停、账号变化或目标不符时不沿旧计划继续。
- 复盘由现有的计划和研究队列触发。可用工具限于方法、参考资料和获准的研究能力。到期前检查计划，保存前复核版本和证据。读取经营技能不创建日程，不代表已获发布许可。
- 多次验证的操作路径沿用引擎候选技能、试用、版本和回滚机制。运营方法的改进先保留在本账号的待验证研究中。单条反馈不改写通用技能。
- 同一轮同一工具和相同参数的登记复用原回执。其他回合、不同目标或换一种工具时仍要核对原始状态。最后一次自动唤醒不再开放启动工作的工具或安排动作。

## 平台规则和方法改进

平台技能只维护平台差异。小红书、抖音、快手、微博和 B 站的 references 统一使用 content-format.md、distribution.md、metrics.md、platform-rules.md 和 publishing.md。涉及当期政策或数值时查官方来源和适用日期，平台文件只列查证项。账号特有的假设留在该账号的研究中。

用户纠正或反馈重复出现时，按需读 [方法改进](../skills/conversation/learning/skill-improvement/SKILL.md)。主对话只带入同话题最近一次电脑任务的在途信息或已核验的成片元数据，新任务会取代旧记录。复盘成片时 save_research 可引用本话题的 computer_ 编号和其他独立样本。宿主核对账号、话题、状态、终态视频回执和附加来源，仅生成规格标签。记录不自动升级为公共规则。自动唤醒只凭视频完成通知不能写入研究或启动试验。

## 电脑能力和交付视频

- about_loop 说明产品能力。inspect_capabilities 核对本机的 Codex 安装、电脑模型配置和媒体工具版本，scope=all 还汇总手机、流程和 MCP 开放范围。设定就绪不证明凭据有效，版本探测不证明任务能完成。扩展媒体工具时维护固定的检测命令、用途和调用入口，不运行技能提交的自定义探测命令。
- [视频制作](../skills/conversation/execution/video-production/SKILL.md) 指导主对话通过 computer_task 提交 video=true。只要脚本或分镜就停在文字交付。电脑任务沿用 LOOP 托管的 Codex 和独立 CODEX_HOME。只读任务、普通任务都不提供渲染工具。
- 在系统 PATH 提供 MotionHarness CLI、FFmpeg 和 FFprobe。Windows 支持 npm 全局安装的 CLI 和配套媒体程序。检测到这些工具后，可写视频任务可按页用 motion_guide 读取 mh skill。render_motion 在宿主独立临时目录用固定场景模板渲染结构化文字分镜。模型只能传有限的分镜数据，不接受外部脚本、路径或任意命令。导出到任务目录下的新工程，保留 mh.json、src/scene.js、package.json 和 output.mp4。
- 直接渲染支持横竖或方形无声文字动效，24 帧每秒，至多 16 幕、总计 120 秒。素材剪辑和自定义画面由 Codex 按原沙箱权限另行制作，交付到任务目录根部的 output.mp4。验收检查本轮新文件、尺寸、时长与完整解码。画面内容、素材使用范围和实际业务效果需另外核实。
- [Shouzhuo SFX](../skills/conversation/execution/shouzhuo-sfx/SKILL.md) 随 LOOP 分发，来源为 [上游 ef09345](https://github.com/Shouzhuo03/Shouzhuo-SFX-skill/tree/ef093457066554da4afbbdcc1d3f03b925de54ac/shouzhuo-sfx)，保留 MIT 许可。LOOP 补充了任务说明，合片按视频时长补齐或裁剪音频，避免原声混音时无限补静音。技能启用时，桌面端只向可写视频任务传入内置目录。Codex 在原任务权限下运行 Python 3.9+，合片需 PATH 中的 FFmpeg 和 FFprobe，无需 MotionHarness。静音或只留原声时跳过。
- 固定时间轴的关键动作按实际切点生成音效，保留 actions.json、sfx.wav 和 sfx.cues.json。默认混入首条原声，多轨需求需另行处理。根目录新导出的 output.mp4 优先于无声底片，回执保留原动效工程。验收解码首条视频流及存在的首条音轨，`hasAudio` 仅表示存在音轨，音效对齐和听感需另查。
- 在 agent 目录执行 `bun eval/video-smoke.ts <托管的 Codex 可执行文件路径>`。需要本机 127.0.0.1 的 8080 端口空闲。脚本使用隔离的临时 Codex 配置和模拟模型响应，运行真实 app-server、读取指南、渲染和验收，再检查无新文件的失败分支。加 `--sfx` 会在测试中模拟对固定合成命令的单次授权，验证动作时间表、合片音轨与工程路径。样片和工程保存在 agent/dist/video-smoke-* 中。

## 旧版兼容

保留历史表和旧轨迹读取，移除内置专业角色、委派工具及后台委派 RPC。首次启动新 Core 时，在一个事务内停止旧版未完成的分析子记录，将仍在执行的对应意图转为等待，并在原话题提示。已完成的记录和普通手机任务不变。旧版角色请求不能作为主对话运行。

## 离线验证

在 agent 目录执行下列命令。

```sh
bun run typecheck
bun x tsc -p eval/console --noEmit
bun test src/single-loop.test.ts src/capabilities.test.ts src/chat-context.test.ts src/phone-chat.test.ts eval/console
bun eval/agents.ts
bun eval/agents.ts --research
```

第一组对照比较同一主 Agent 使用或不使用运营方法，第二组比较账号历史有无。离线预设工具调用，只验证接线。显式添加 --live 1 会调用已配置的模型并产生费用。真实效果应先看 review.md 盲评，核对误操作、证据和返工，再看 metrics.tsv 的调用、耗时和费用。结果写入 agent/dist 下独立目录。

在仓库根目录验证宿主和引擎。

```sh
cargo test -p loop-core --lib -- --test-threads=3
cargo test -p echo-hand --lib --test core_ipc -- --test-threads=3
cd engine
pnpm run typecheck
pnpm test
```
