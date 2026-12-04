# Proma 记忆架构调研(含 Nowledge Mem)

- 调研日期:2026-12-03
- 调研对象:`github.com/proma-ai/Proma`(Electron 桌面通用 Agent),以及被线索指为其记忆后端的 Nowledge Mem(`mem.nowledge.co`)
- 源码快照:Proma `main` @ `86d9dfb511db4c1e3ffded3b6c3e312996f50cbf`(2026-09-26,`apps/electron/package.json` version `0.19.58`,tag `v0.19.58`)。下文写 `P:路径` 即该快照下的仓库路径,行号针对该快照。
- Nowledge 来源:`mem.nowledge.co/docs/*`(含 `llms.txt` / `llms-full.txt`)、`github.com/nowledge-co/community` 的 `nowledge-mem-proma-plugin/`(plugin 版本 0.1.10,2026-11-26)与 `integrations.json`。
- 标记约定:【文档明说】= 官方文档/README/提交说明直接写明;【源码里看到】= 读源码得到;【推断】= 我的推断,不是来源原话。提交记录(commit message / diff)按一手源码对待,会注明 sha。
- 没有使用 DeepWiki 等二手页面作为依据。`git clone` 与 tarball 下载均因网络慢超时,改用 GitHub tree API + raw 文件逐个下载(共 935 个 ts/tsx/md/json 文件,放在 `/tmp`,已清理);源码结论只覆盖这些文件,二进制与 >400KB 的文件未读。

---

## 0. 先给结论(事实层面)

1. 【源码里看到】Proma 当前(v0.19.58)**没有任何 Nowledge Mem 代码**:对 `Nowledge`/`nmem`/`mem.nowledge` 的全仓库检索(ts/tsx/md/json)零命中(`knowledge-maintenance` 等含 "knowledge" 的词不算)。
2. 【源码里看到】Nowledge 曾以「设置页卡片」形式存在过:`#897`(`87b2814d`,2026-06-22,package version 0.12.32→0.12.33)加入,`#1507`(`e2ef256c`,2026-08-08,0.16.14→0.16.15)"remove Nowledge integration" 整体删除。所谓卡片只是一个"复制配置提示词到剪贴板"的按钮,真正的接入(MCP + hooks + skills)是**用户让 Agent 执行提示词、写到用户自己的 `~/.proma/` 目录**,Proma 主进程没有任何记忆读写逻辑与 Nowledge 对接(细节见 §2.0)。
3. 【源码里看到】Proma **自己有一套记忆**,且与 Nowledge 无关:全是**文件**——项目根 `AGENTS.md`、Proma 工作区 `AGENTS.md`、工作区 `memory/`(`MEMORY.md` 索引 + 主题 Markdown)、Skills、会话工作台、项目 `.context/`。没有数据库、没有向量/全文索引、没有专门的记忆工具;读写都靠模型用通用文件工具,加上 UI 里的编辑器。
4. 【源码里看到】Proma 的 Agent 内核现已是 **Pi 单运行时**(`@earendil-works/pi-coding-agent` 0.87.1);Claude Agent SDK 运行时已退役(`P:apps/electron/src/main/lib/agent-session-manager.ts:66,186-215`,`INDEX_VERSION = 2`:"v2 将 Claude runtime 退役为 Pi-only",旧 Claude 会话被标为只读 `legacyTranscript`)。`P:` 全仓库对 `claude-agent-sdk` 的 import 零命中。题设里"Proma 底层用 Claude Agent SDK"对当前版本不成立。
5. 【文档明说】Nowledge 官方文档(2026-12-03 抓取)仍把 Proma 描述为 Claude Agent SDK 宿主(hooks 写进 `~/.proma/sdk-config/.claude/settings.json`,启动上下文写进工作区 `CLAUDE.md`)。该描述与 §4 列出的 Proma 源码事实有出入。

### 0.1 时间线(均来自 Proma 提交记录,日期取 commit author date)

| 日期 | 提交 | 事件 |
| --- | --- | --- |
| 2026-02-24 | `82cdbd95` #40 | 引入 MemOS Cloud 记忆:主进程 HTTP 客户端 + 工具 `recall_memory/add_memory`(`mcp__mem__*`),凭据在 `~/.proma/memory.json`,Chat 与 Agent 模式都可用 【源码里看到(提交信息)】。HEAD 中已无 `memos`/`recall_memory`/`add_memory`/`memory.json` 任何命中;删除提交未定位(未核实) |
| 2026-06-22 | `87b2814d` #897 | 设置页加 Nowledge Mem 卡片(复制配置提示词) |
| 2026-07-01 | `a8b8d186` #1047 | 工作区「记忆」Tab:展示/编辑 `.claude/memory/` 文件,自动保存、防 symlink 逃逸 |
| 2026-07-17 | `1b89bbd6` #1170 | 合入 pi-agent 运行时 |
| 2026-08-08 | `e2ef256c` #1507 | 删除 Nowledge 集成(同提交新增 `local-knowledge-context.ts`,即"本地 recall") |
| 2026-08-09 | `b9ffde53` #1508 | 删除"自动本地 recall"(`local-knowledge-context.ts` 全文删除) |
| 2026-08-09~10 | `f0c043fe` `1e967d79` `0e4d2f9b` `9d6741c6` `903e9a61` | 重构工作区知识维护:`memory/` 取代 `.claude/memory/`、自整理与时间语境规则 |
| 2026-08-12 | `8bec922f` #1572 | README 声明 Pi 为唯一 Agent 内核 |
| 2026-08-23~28 | `d80970de` 等 | 记忆文件变更在 diff 面板显示;LiveMarkdown 编辑 |

---

## 1. Proma 本体

### 1.1 记忆有哪些层/种类

Proma 把"记忆"拆成互不重叠的几层。系统提示词里有一张官方分层表(`P:apps/electron/src/main/lib/agent-prompt-builder.ts:152-162`)【源码里看到】;README 也说"记忆也是区分项目的……`AGENTS.md` 是项目层级的……`MEMORY.md` 是整个记忆的索引,下面是具体类目下的记忆"(`P:README.md:153-157`,`P:README.en.md:112-116`)【文档明说】。

「项目」在代码里即 agent workspace(slug)。Proma 配置根目录是 `~/.proma/`(开发模式 `~/.proma-dev/`)(`P:apps/electron/src/main/lib/config-paths.ts:27-48`)。

| 层 | 位置 | 格式 | 谁写 | 谁读 | 生命周期/范围 |
| --- | --- | --- | --- | --- | --- |
| 项目地图:项目根 `AGENTS.md`(及子目录 `AGENTS.md`) | 用户本地项目根;若项目是 Proma 托管项目则为 `~/.proma/agent-workspaces/{slug}/workspace-files/`(`agent-workspace-manager.ts:233-235`,`config-paths.ts:366-387`) | Markdown;允许 `<!-- proma:... -->` 受管区块 | 用户;获授权后 Agent | Agent 每次运行开头 + 访问子目录时懒加载(§1.3) | 项目级,随项目文件走 |
| Proma 工作区规则 | `~/.proma/agent-workspaces/{slug}/AGENTS.md` | Markdown | 用户;获授权后 Agent | 每次运行 | 工作区(项目)级;只放 Proma 执行环境/流程/指向项目根的入口 |
| 协作记忆 | `~/.proma/agent-workspaces/{slug}/memory/`:`MEMORY.md`(仅索引)+ 主题文件,常见 `user-profile.md` `collaboration.md` `lessons.md` `decisions.md`(非强制) | Markdown,无 frontmatter 约定 | Agent(最小增量直接写)、用户(UI 编辑器) | Agent 按需读(§1.3) | 工作区(项目)级;不跨项目 |
| Skills | `~/.proma/agent-workspaces/{slug}/skills/`(默认 skills 在创建时从 `~/.proma/default-skills/` 拷入,`agent-workspace-manager.ts:237`) | `SKILL.md` | 用户/Agent | 系统提示词动态注入 Skill 元数据,匹配时读全文 | 工作区级 |
| 会话工作台 | `~/.proma/agent-workspaces/{slug}/{sessionId}/`(新布局直接用该目录;旧会话用其下 `.context/`)(`agent-prompt-builder.ts:47-79`) | 任意文件(todo/plan/handoff/笔记) | Agent | Agent | 会话级;"不自动升级为长期知识" |
| 项目 Context | `<项目根>/.context/` | 任意文件 | 仅用户要求或交付跨会话资料时写 | 按任务读 | 项目级 |
| 会话转录 | `~/.proma/agent-sessions/{id}.jsonl` + 索引 `~/.proma/agent-sessions.json`(`agent-session-manager.ts:1-10`);Pi 自己的 session artifact 在 `~/.proma/sdk-config/sessions`(`agent-orchestrator.ts` 传入 `piSessionDir`) | JSONL | Proma 主进程 | 恢复会话;被 `&` 引用时由 CLI 渐进读取 | 会话级 |
| Chat 模式对话 | `~/.proma/conversations.json` + `~/.proma/conversations/{id}.jsonl`(`config-paths.ts:76-104`) | JSONL | 主进程 | Chat 模式 | 会话级;在 HEAD 中未见 Chat 模式读写记忆的代码(`chat-service.ts` 无 memory 命中)【源码里看到】 |
| 用户档案 | `~/.proma/user-profile.json`(`user-profile-service.ts`) | JSON:仅 `userName` + `avatar` | 用户 | 系统提示词只取 `userName`(`agent-prompt-builder.ts:91,128`) | 全局 |
| 工作区配置里的记忆元数据 | `~/.proma/agent-workspaces/{slug}/config.json` 的 `projectKnowledgeMaintenanceApproved`、`memoryReview.lastPromptAt`(`agent-workspace-manager.ts:1869-1925`) | JSON | 主进程 | 主进程 | 工作区级;注释称"仅为调度元数据,Markdown 仍是长期记忆来源" |
| 自动化"跨运行记忆" | 约定放 `<项目 Context>/automation/<task-slug>/notes.md`(`P:apps/electron/default-skills/automation/SKILL.md:195-219`) | Markdown | 自动化任务里的 Agent,靠 prompt 约定 | 下一次运行 | 任务级约定,非代码机制 |

- 【源码里看到】没有"用户全局记忆"层:除 `user-profile.json`(姓名/头像)外,所有记忆路径都挂在 workspace slug 下。早期设想的"全局记忆"(`P:proma-thinking/proma-2026-q1-thinking.md:31,60`,拟用专门的 Claude Agent SDK 实例定时重整)在 HEAD 中没有对应实现:`apps/electron/src/main` 里含 "memory" 的文件只有 `ipc.ts`、`pi-agent-adapter.ts`、`agent-memory-refresh-service.ts`、`agent-orchestrator.ts`、`agent-prompt-builder.ts`、`agent-workspace-manager.ts`、`workspace-memory-change-watcher.ts`、`workspace-memory-window.ts`、`chat-tool-config.ts`、`menu.ts`(`channel-manager.ts` 的 "memory" 指内存)。【推断】即不存在后台自动整理记忆的 Agent。
- 【源码里看到】旧版长期记忆目录 `.claude/memory/` 已被迁移到 `memory/`;旧工作区 `CLAUDE.md` 迁移为 `AGENTS.md`(`agent-workspace-manager.ts:1206-1210,1235-1277,1302-1380`)。提示词明令"不要读取、创建或修改 `.claude/memory/`"(`agent-prompt-builder.ts:166`)。

### 1.2 写入路径

1. **用户手写**【源码里看到】:工作区「记忆」Tab(`P:apps/electron/src/renderer/components/agent-skills/WorkspaceMemoryTab.tsx`)与独立窗口 "Proma · 工作区记忆"(`workspace-memory-window.ts:11`,`WorkspaceMemoryWindowApp.tsx`)可列出/读/编辑 `memory/` 与 `AGENTS.md`。IPC 只有 list/read/write 三个(`packages/shared/src/types/agent.ts:1959-1984`);写入走 `writeWorkspaceAutoMemoryFile`(`agent-workspace-manager.ts:1641-1658`):传入 `expectedContent` 与磁盘不一致则抛错"文件已被外部更新"(乐观并发),单文件上限 10MB,原子写。提交 `a8b8d186` 说明编辑 800ms 防抖自动保存、路径做 `realpath` 防 symlink 逃逸【源码里看到(提交信息)】。
2. **模型主动写**【源码里看到】:没有专门的记忆工具;Agent 用通用 Write/Edit。规则全在系统提示词(`agent-prompt-builder.ts:155-167`)与默认 Skill `knowledge-maintenance`(`P:apps/electron/default-skills/knowledge-maintenance/SKILL.md`):
   - 写前必须先读 `MEMORY.md`、`user-profile.md` 与相关主题文件;只写"用户直接表达、已验证或重复出现、会影响未来协作判断的稳定知识";不得从单次行为推断。
   - **审批规则(写在 prompt 里,不是代码闸门)**:最小增量"直接写入并在完成后说明",**不得**先问"要不要记住";删除/大段覆盖、冲突、不确定推断、敏感个人信息"先确认"。
   - 时间敏感内容须在正文相邻标注发生/生效/截至时间,不能用文件 mtime 代替(`agent-prompt-builder.ts:167`;`knowledge-maintenance/SKILL.md`)。
   - 两份 `AGENTS.md` 与 `memory/` 的写权限不同:`AGENTS.md` 仅在用户点过「同意并开始建立」(置 `config.json.projectKnowledgeMaintenanceApproved = true`)后 Agent 才可主动创建/改;未授权时只能"提出候选"(`agent-prompt-builder.ts:118-124`;`agent-workspace-manager.ts:1949-1958`)。`memory/` 写入不依赖该开关。
3. **触发语**:`knowledge-maintenance` Skill 的 description 列出"记住""以后这样做""你又忘了"等;内置 `proma-coach` Skill 把"重复提醒/偏好/纠错"路由到 AGENTS.md / Memory / Skill / Context 之一(`P:apps/electron/default-skills/proma-coach/SKILL.md`,"核心原则 1:先分类,再维护")【源码里看到】。
4. **引导式初始化**:记忆 Tab 的「同意并开始建立」发送 `buildWorkspaceKnowledgeBootstrapPrompt()`(三阶段:先建项目地图→再通过真实对话建协作画像→历史会话只作补证据,本次不读),并把授权落盘(`workspaceMemoryInitPrompt.ts`;`WorkspaceMemoryTab.tsx:372,464-469`)。
5. **历史会话整理**:Tab 里「授权整理」+ 范围选择(近 1/2/3 个月/全部)发送 `buildWorkspaceSessionEvidencePrompt`:先只看会话元信息,首批至多 3 个高信号会话,按需读局部,够了就停,不得全量扫描(`workspaceMemoryInitPrompt.ts`;`WorkspaceMemoryTab.tsx:477-495`)。
6. **懒周检邀请**(唯一的"自动"成分):每次**前台**运行时 `claimWorkspaceMemoryRefreshOpportunity` 检查 `memory/` 最近修改时间之后是否有更新的会话(**含已归档**),且距上次邀请/记忆更新 ≥ 3 天(`WORKSPACE_MEMORY_REVIEW_INTERVAL_DAYS = 3`),命中则在系统提示词里加一段"项目记忆复查邀请",让 Agent 在完成当前请求后用 `AskUserQuestion` 询问用户是否授权读取这些会话;邀请时间立即写入 `config.json.memoryReview.lastPromptAt`(`agent-memory-refresh-service.ts` 全文 43 行;`agent-prompt-builder.ts:172-178`)。代码注释:"Users are invited, never automatically scanned"。仅在非自动化、非 `triggeredBy`(桥接/委派)且已有 `user-profile.md` 时触发(`agent-orchestrator.ts:1526-1537`)。
7. **工具权限**:Agent 写 `memory/` 走普通 Write/Edit,受 permission mode 约束;plan 模式下 Write/Edit 只允许写会话 `plan/` 下的 Markdown(`agent-orchestrator.ts` `canUseTool` 的 `switch (currentMode)`,约 1444-1488)【源码里看到】。因此 plan 模式下 Agent 无法写记忆【推断,基于该分派逻辑】。
8. **没有**:hooks、MCP 记忆服务、会话结束后的自动提取、自动摘要入库——HEAD 的 `src/main` 中未见这些路径【源码里看到:检索无命中】。`packages/shared/src/types/agent.ts:1013` 的 `BuiltinMcpCategory` 含 `'memory'`,但内置 MCP 清单 `default-mcp.json` 的 `servers` 为空数组(注释"旧 Nano Banana 内置能力已移除")【源码里看到】。

### 1.3 读取路径

1. **系统提示词**(每次运行重建,`agent-orchestrator.ts:1538-1553` 调 `buildSystemPrompt`)含:`记忆索引`与 `memory/` 的**绝对路径**、分层表、写入规则;"需要原文或更多细节时,再按当前任务读取两级 Context、记忆索引或 Skill 元数据;**禁止无差别全量扫描**"(`agent-prompt-builder.ts:143-167`)。**记忆正文不进提示词**:全仓库只有 `agent-prompt-builder.ts` 引用 `MEMORY.md` 路径,没有任何代码读取其内容注入上下文(UI 除外)【源码里看到】。
2. **AGENTS.md 进上下文**:
   - 工作区 `AGENTS.md`:`readWorkspaceAgentsMd`(上限 10MB,超限抛错)读成 `{path, content}`;项目根及沿途子目录的 `AGENTS.md`/`AGENTS.MD`/`CLAUDE.md`/`CLAUDE.MD` 由 `resolveProjectInstructions` 解析,**每个目录至多取一个文件**、优先级 `AGENTS.md > AGENTS.MD > CLAUDE.md > CLAUDE.MD`;单文件 >64KB 或累计 >128KB 的**整个文件被忽略并记 diagnostics**(不截断);指向项目根外的符号链接被忽略;**不向项目根之上查找**(`project-instruction-resolver.ts:5-13,123-194`)。
   - 工作区文件在前、项目文件在后,经 `agentsFilesOverride` 交给 Pi,由 Pi 负责最终 `<project_context>` 格式化(`agent-orchestrator.ts:1496-1525`;`adapters/pi-resource-loader-overrides.ts` 全文;`pi-agent-adapter.ts:1519`)。Proma 以 `noContextFiles: true, noExtensions: true, noSkills: true, appendSystemPrompt: []` 关闭 Pi 的环境自动发现(`pi-resource-loader-overrides.ts`,`createPromaManagedResourceLoaderOptions`)。
   - **子目录懒加载**:`ProjectInstructionScopeController` 监听 Pi 的 `tool_call`;当 `read/edit/write/grep/find/ls` 的目标目录落在项目根内且激活了尚未投递的指令文件时,**阻断该次调用**并提示"请在下一轮收到指令后重试",下一次 `before_agent_start` 把 `## 已按访问路径激活的项目指令` 追加到 system prompt(含 `source/scope/kind/hash` 属性);该目录仅有 legacy `CLAUDE.md` 时,还会阻断对其他文件的 edit/write,直到创建同目录 `AGENTS.md`(`adapters/pi-project-instruction-scope.ts:86-151`)。投递记录按 `path+contentHash` 去重,指令内容变化会重新投递(`:27-29,114`)。
3. **`memory/` 文件**:只由模型按需用 Read/Grep 读取;唯一代码侧的读取是 `getWorkspaceMemoryGuidance` 只检查 `memory/user-profile.md` 是否存在,不存在则往提示词加一节"协作知识状态"(`agent-workspace-manager.ts:1975-1985`;`agent-prompt-builder.ts:168-171`)。`memory/` 总量与 `MEMORY.md` 长度**无上限**,UI 读单文件上限 10MB。
4. **每条消息的动态上下文** `buildDynamicContext`:当前时间、工作区名、MCP 服务器清单、cwd、用户打开的浏览器页/Vault 位置(`agent-prompt-builder.ts:226-287`)。不含记忆。
5. **曾经有过、已删除**:`local-knowledge-context.ts`(2026-08-08~09 存在不足一天)——每次用户消息构造 `<local_recall>`,总预算 11,000 字符,含 `MEMORY.md`(≤3,200 字)、关键词命中的 1 个 memory 详情(≤2,200)、命中"继续/进度/待办/交接"等词时的 `handoff.md`/`todo.md`、`.context/` 里按 2 字 n-gram 关键词打分的至多 2 个文件(各≤2,000);评分只看文件名+标题+前 2,000 字(`e2ef256c` 中该文件;`b9ffde53` 删除)【源码里看到(提交历史)】。HEAD 没有等价物。
6. **跨会话读取**:
   - 同会话续写:优先 Pi resume(`sdkSessionId`/`piSessionFile`);无 resume 时把最近 `MAX_CONTEXT_MESSAGES = 20` 条消息拼成 `<conversation_history>` 并附 `<session_info>` 指示用 session-cleaner 读完整历史(`agent-session-context-prompt.ts:5,94-143`;`agent-orchestrator.ts:1139-1144`)。
   - 引用其他会话:用户拖拽或输入 `&`,注入 `<referenced_sessions>`(只给会话 id/标题/历史路径与读取指引,不给内容);要求先 `proma session info → outline/search → export --turns A-B`,CLI 在未指定区间且输出 >50KB 时拒绝输出(`agent-session-context-prompt.ts:183-220`;`P:apps/electron/default-skills/session-cleaner/SKILL.md`)【源码里看到】。
7. **上下文压缩**:使用 Pi 原生 `session.compact()`;`reserveTokens = ceil(contextWindow × 0.2)`,即占用约 80% 自动压缩(`packages/shared/src/utils/pi-compaction.ts`;`pi-agent-adapter.ts:1435-1464`);手动 `/compact`;另有模型可调用的 `CompactContext` 工具,描述要求调用前先把"durable handoff/checkpoint"写进会话工作台或项目文件,压缩后注入 `<proma_compaction_continuation>` 续跑(`pi-agent-adapter.ts:728-734,833-837`)。压缩摘要如何生成属于 Pi 包内部逻辑,**未核实**。

### 1.4 整合、去重、遗忘

- 【源码里看到】**没有**自动去重/合并/过期/置信度代码。整合完全靠 prompt/Skill 规则:`knowledge-maintenance` 的"主动重整"——写入时顺带检查主题边界;一个主题文件累积 **3 个以上可独立命名主题**或新内容不属其标题范围就拆分/迁移;合并重复结论,修订冲突或被推翻的结论而不是追加冲突条目;对长期未验证的内容删除或标"待确认";重整后同步 `MEMORY.md`;涉及大段覆盖/作用域不明/敏感信息先提候选再确认(`knowledge-maintenance/SKILL.md` "Memory 的组织/主动重整")。该规则由 `9d6741c6`(2026-08-09)加入。
- 【源码里看到】**时间语境**:要求正文标注发生/生效/截至时间(`903e9a61`,2026-08-10),稳定事实无需时间戳。
- 【源码里看到】**版本/审计/撤销**:没有版本库、回收站或撤销。可见的只有 UI 侧的变更观察:`WorkspaceMemoryWatcher` 对 `memory/` 做 fs.watch(深度≤6、目录≤128、跟踪文件≤512,单文件 diff 快照≤96KB,防抖 180ms,忽略 symlink),产出 `created/modified/deleted` + 最多 8 行增/删的预览,经 IPC 推到渲染进程的变更 Dock/Shelf(`workspace-memory-change-watcher.ts:7-12,32-49`;`renderer/components/agent-skills/WorkspaceMemoryChange*.tsx`)。快照存内存,不持久化【源码里看到:`snapshots` 是 Map】。代码注释提到避免把 run 开始前的变更误归属到新 run(`:157`),说明 UI 会把记忆变更与某次运行关联;关联细节未深读。
- 【源码里看到】**迁移时的冲突处理**:`.claude/memory/` → `memory/`、工作区 `CLAUDE.md` → `AGENTS.md` 均"绝不合并或覆盖内容不同的双文件":内容相同则清理旧的,不同则两份都保留并在 `WorkspaceMemorySummary.instructionConflict / legacyAutoMemory` 里报告给 UI(`agent-workspace-manager.ts:1230-1277,1279-1380,1543-1580`)。
- 【源码里看到】**遗忘**:无过期机制。删除只能由用户在文件系统/让 Agent 删(见 §1.2 审批规则),`memory/` 没有 delete IPC。
- 【文档明说】作者的设计意图:不做宽泛的"关联搜索/RAG 式记忆"——"记忆也很难做,首先是这个词的定义……比较确定的很小一部分其实是'关联搜索'";Proma 的取向是:一个几百字的 User profile schema 拼进提示词;严肃工作场景里"大部分应该被记住的东西"通过内置 Skill Proma Coach 引导存成文档,流程化内容转成 Skills(`P:proma-thinking/proma-2026-q2-q3-thinking.md:40-44`)。

### 1.5 用户可见与可控

- 【源码里看到】界面:左栏/侧栏有「记忆」组件(`AgentSkillsView.tsx:242,655` 显示记忆数 = `AGENTS.md` 存在 +  `memory/` 文本文件数;`SidePanel.tsx:939-946,1630-1633` 在右侧工作区 Tab 打开),可打开独立窗口;文件树按 `MEMORY.md` 优先排序;支持编辑、自动保存、"在文件夹中显示"(`WorkspaceMemoryTab.tsx:558` `showItemInFolder`);`AGENTS.md` 与 `memory/` 都在同一 UI。
- 【源码里看到】不可见/不可控:UI/IPC 没有删除、导出、版本回滚接口;导出只能靠用户自行拷贝 `~/.proma/agent-workspaces/{slug}/`【推断】。
- 【源码里看到】隔离:记忆按 workspace slug 分目录;提示词要求"绝不跨工作区扫描";`resolveAutoMemoryFilePath` 拒绝 `..` 与经 symlink 逃出 `memory/`(`agent-workspace-manager.ts:1421-1451`);项目指令只在用户授权的项目根内解析,符号链接指向根外会被忽略。未发现"无痕/不记忆"模式【源码里看到:未见】。
- 【源码里看到】存储清理页的类别含 `agent-sessions`、`sdk-config`(`storage-service.ts:30,298`);`memory/` 是否被某个清理类别覆盖**未核实**。
- 数据在本机 `~/.proma/`;当 Agent 读取记忆文件时内容会随普通请求发给所选模型渠道【推断,通用机制】。商业版 Proma Cloud 是否另有云端记忆:README 只提到 Skills 分发等(`P:README.en.md` 对比表),**未核实**。

### 1.6 多 Agent / 多会话共享

- 【源码里看到】子会话/委派会话复用父会话的 `workspaceId`(`agent-collaboration-tools.ts:710` `createAgentSession(title, ctx.channelId, ctx.workspaceId, ...)`),因此读同一套 `AGENTS.md` 与 `memory/`;自动化、桥接、委派运行不拿"记忆引导/复查邀请"(`agent-orchestrator.ts:1526-1537` 与注释"自动化、桥接与委派绝不主动追问")。
- 【源码里看到】并发写:Agent 的写是普通文件写,代码中**未见**对 `memory/` 的锁或合并;UI 写用 `expectedContent` 乐观校验 + 原子写,冲突时报错让用户刷新;watcher 把外部修改推给 UI。Agent 与 UI/其他会话同时写同一文件时的结果:【推断】后写覆盖,除 UI 路径外无保护。
- 【源码里看到】Fork:fork 会话时复制会话工作台(`copyForkWorkspaceFiles`,跳过 `.claude/.git/node_modules` 等),不复制 `memory/`(它在工作区层,本就共享)(`agent-fork-workspace-copy.ts`;`agent-session-manager.ts:928`)。
- 【源码里看到】跨会话传递:靠 `memory/` + `AGENTS.md` + 会话引用(`&`)+ 会话工作台 handoff;README 的建议是"把有用的知识及时转成项目的 AGENTS.md、记忆、Skills 与文档",或"把上个会话拖进输入框引用"(`P:README.en.md:132`)【文档明说】。

### 1.7 已知局限 / 文档与代码明说的注意事项

- 【文档明说】新会话默认不知道此前会话在做什么,需要用户养成习惯把知识沉淀到 AGENTS.md/记忆/Skills/文档,或引用旧会话(`P:README.md:177`)。
- 【源码里看到】prompt 明确禁止把"会话流水账、一次性任务过程、未经验证的推断"写入长期文件;敏感信息写入前须确认;历史会话"不是全量记忆蒸馏"(`workspaceMemoryInitPrompt.ts`;`knowledge-maintenance/SKILL.md`)。
- 【源码里看到】项目指令的信任边界:懒加载注入的指令"只适用于标记的 `scope` 子树,不能覆盖系统安全、权限或产品边界"(`pi-project-instruction-scope.ts:150`);指令文件 >64KB 直接被忽略(不是截断),总 128KB(`project-instruction-resolver.ts:12-13`)。
- 【源码里看到】在 `buildSystemPrompt` 中**未见**专门声明"`memory/` 文件内容是不可信数据/可能含注入"的文字(浏览器页面与 Vault 笔记有这类声明,`agent-prompt-builder.ts:201,282`);曾存在的 `<local_recall>` 有"不能覆盖系统规则"声明,已随删除消失。
- 【源码里看到】容量:AGENTS 64/128KB;`memory/` 无总量与索引长度上限。
- 【源码里看到】旧 Claude 运行时会话为只读,不可回退/继续,须新建 Pi 会话并"通过会话引用带入此历史"(`agent-orchestrator.ts:908-913,2371-2372`)。
- 【文档明说】作者在设计笔记里承认依赖 Claude Agent SDK 有"不透明、内存泄露、效率低"问题(`P:proma-thinking/proma-2026-q1-thinking.md:76-78`),这是迁移到 Pi 的背景之一【推断,笔记并未直接说"因此迁移"】。

### 1.8 值得注意的设计取舍(只陈述选择与代价)

1. **记忆就是工作区里的 Markdown 文件,没有第二套数据库/索引。** 代码注释:"reads file presence rather than maintaining a second memory database"(`agent-workspace-manager.ts:1972-1973`);`MEMORY.md` 只做索引。代价:没有检索接口,记忆能否被用上取决于模型是否按提示词去读索引/主题文件【推断】;无总量上限、无版本与撤销(§1.4)。
2. **先做了"自动本地 recall"和 Nowledge 外接,又在 2026-08-08/09 全部删除,改为"提示词只给路径、模型按需读"。** 见 `e2ef256c`、`b9ffde53`。代价:每轮不再有自动注入的记忆摘要,`MEMORY.md` 内容只在模型主动读时才进上下文【推断】;好处是上下文里没有基于关键词匹配的召回噪声(提交未写理由,此条为【推断】,仅陈述"被删除"这一事实)。
3. **"项目地图"与"协作记忆"分层、写权限不同。** `AGENTS.md`(会影响所有 Agent 行为)须用户一次性显式授权后 Agent 才能主动维护;`memory/` 最小增量可直接写并事后告知,删除/覆盖/冲突/敏感才先确认(`agent-prompt-builder.ts:118-124,155-167`)。代价:这些约束只在 prompt 层,没有代码闸门(plan 模式的 Write/Edit 限制除外)【推断】。
4. **历史会话只作"经授权的补充证据",分批限量,3 天一次邀请而非自动扫描。** (`agent-memory-refresh-service.ts`、`workspaceMemoryInitPrompt.ts`)代价:没有自动提取,记忆更新依赖用户点同意与 Agent 的判断,距上次更新超过 3 天且有新会话时才会被提醒。
5. **Pi 单运行时 + 关闭环境自动发现,指令按"访问路径"确定性、懒加载注入。** 代价/副作用:首次访问某子目录的文件工具调用会被阻断一次再重试(`pi-project-instruction-scope.ts:119-122`);第三方基于 Claude Agent SDK 的挂钩方式(`.claude/settings.json` hooks)在 Proma 源码中没有对应处理【源码里看到:检索 `SessionStart/UserPromptSubmit/asyncRewake` 零命中】,Pi 包本身是否读取该文件**未核实**。

---

## 2. Nowledge Mem(Proma 的记忆后端)

### 2.0 与 Proma 的关系:是什么、现在还在不在

- 【文档明说】Nowledge 官方页称 Proma 可通过三条线接入:MCP 工具、生命周期 hooks(保存 Proma Agent 会话为 Mem thread)、把 Mem 的上下文写进工作区 `CLAUDE.md`;另有 Proma Chat 历史由 Mem 应用直接读本地目录导入。页内称"Proma v0.13.0 及以上在 Memory 设置里有 Nowledge Mem 卡片,复制一段 setup prompt 粘到 Agent 模式"(https://mem.nowledge.co/docs/integrations/proma)。
- 【源码里看到】卡片真实形态(取 `e2ef256c^` = `b38980d7` 的文件):`apps/electron/src/renderer/components/settings/MemorySettings.tsx`(169 行)——"仅展示配置提示词,不持久化任何凭证";做三件事:① 外链下载页;② 按钮把内置的 `nowledge-mem-prompt.md`(229 行)复制到剪贴板;③ 遍历工作区能力,凡 `mcp.json` 里有名为 `nowledge-mem` 的 MCP 就显示"已在 N 个项目配置"徽标。它挂在设置里 **Chat 工具** Tab 的"记忆"区(`ToolSettings` 内嵌 `MemorySettings`),不是独立"记忆"设置页(该独立页在 `82cdbd95` 时曾存在)。
- 【源码里看到】提示词(由用户的 Agent 去执行)的步骤:检测 Mem 桌面应用/`127.0.0.1:14242` 服务 → 向用户 `AskUserQuestion` 选目标工作区 → 装 `nmem` CLI → `git clone nowledge-co/community` 并拷贝 `save-to-nmem.py`、`read-working-memory.py` 到 `$PROMA_HOME/scripts/`、5 个 skill 到工作区 `skills/` → 往工作区 `mcp.json` 的 `servers` 写 `nowledge-mem`(`type: "http"`,`headers.APP = "Proma"`)→ 往 `$PROMA_HOME/sdk-config/.claude/settings.json` 写 `SessionStart/UserPromptSubmit/Stop` hooks → 重启 Proma。
- 【源码里看到】Proma 主进程唯一的耦合点:在启动 Claude 运行时的会话前,把环境变量 `PROMA_NOWLEDGE_MEM_ENABLED` 设为 `'1'/'0'`,取决于该工作区 `mcp.json` 的 `servers['nowledge-mem'].enabled`(在 `e2ef256c` 的 `agent-orchestrator.ts` diff 中被删除的一行),供 hook 命令里的 `[ "${PROMA_NOWLEDGE_MEM_ENABLED:-0}" = "1" ] || exit 0` 使用。
- 【源码里看到】`e2ef256c` 删除上述卡片、提示词与环境变量;HEAD 无任何 Nowledge 字样。因此"Proma 的记忆由 Nowledge 提供"在当前版本**不成立**;更准确的说法是:Nowledge 是**用户可自行接入的第三方外挂**,其官方插件仍在维护(plugin 0.1.10,2026-11-26)。
- 【推断】在 HEAD(Pi 单运行时)上,这个外挂的各条线路:
  - MCP:仍可用——Proma 在主进程连接工作区 `mcp.json` 里的 MCP server(stdio/SSE/streamableHttp)并映射成 Pi customTools(`adapters/pi-mcp-tools.ts` 文件头;`packages/shared/src/utils/mcp-transport.ts`)【源码里看到】。
  - hooks 与启动上下文:Proma 源码中没有处理 `.claude/settings.json` hooks 的逻辑,Pi 又被 `noExtensions: true`;并且 Proma 读取的工作区指令文件是 `AGENTS.md` 而非 `CLAUDE.md`,旧 `CLAUDE.md` 在启动时会被迁移改名为 `AGENTS.md`(无 `AGENTS.md` 时)或保留作冲突(§1.4)。所以 hook 写入 `CLAUDE.md` 的 `nowledge-mem:start` 块不会被当作指令加载。以上均为【推断】——Nowledge 侧没有针对 Pi 版 Proma 的说明,也未实测。
  - 会话捕获:插件脚本读取 `~/.proma/sdk-config/projects/**/<session-id>.jsonl`(Claude SDK 的转录布局),并保留对旧 `~/.proma/agent-sessions/*.jsonl` 的回退(plugin README / `save-to-nmem.py:69-71`)【文档明说/源码里看到(插件)】;Proma 当前 Agent 转录写在 `~/.proma/agent-sessions/{id}.jsonl`(Proma 自有格式,`agent-session-manager.ts`),该回退路径的解析器能否读懂该格式**未核实**。
  - Chat 模式导入:Mem 应用直接读 `~/.proma/conversations/*.jsonl`,与 Proma 运行时无关,仍成立【推断】(Proma 仍写该路径,`config-paths.ts:76-104`)。

### 2.1 记忆有哪些层/种类

(https://mem.nowledge.co/docs/memories 、`/docs/threads` 、`/docs/ai-context` 、`/docs/concepts/*` 、`/docs/spaces`;以下均【文档明说】,除非标注)

| 层/对象 | 内容 | 谁写 | 谁读 | 存储/格式 |
| --- | --- | --- | --- | --- |
| Memory(核心单元) | 一条独立可读的事实/偏好/决策…;字段:Title、Content(Markdown)、Type、Labels、Importance(0.1–1.0,默认 0.5)、Created;另有事件时间与记录时间两个时间戳 | 用户(Timeline/CLI/API)、连接的 AI 工具(MCP `memory_add`/`memory_update`)、thread 蒸馏、浏览器扩展 | 搜索、图、Crystal、日报、连接的 AI | 图数据库 + 搜索索引 |
| Memory Type(8 类) | `fact` `preference` `decision` `plan` `procedure` `learning` `context` `event`;未显式传入时创建时由 Mem 分类 | 同上 / 后台 Memory type review | 检索与 Agent 判断 | Memory 属性 |
| Thread | 原始会话全文(消息级),来源标记如 `proma`;可搜索、可蒸馏 | 各连接器自动捕获/导入 | 搜索、`thread_fetch_messages` | 图中的 Thread 节点 + 消息存储 |
| Library | 导入的文档(PDF/Word/PPT/URL…) | 用户 | 搜索与问答 | 图 + 索引 + 可选原文件 |
| Knowledge Graph | 实体(人/技术/概念)与关系、社区聚类 | 后台自动抽取 | 实体/社区/图遍历检索 | KuzuDB |
| Crystal | 由 ≥3 个独立来源的 Memory 汇聚合成的参考条目,链接回来源 | 后台自动合成 | 检索(已确认的有排序加成) | Memory 的特殊种类 |
| Working Memory | 每日早晨生成的简报(活跃主题、未决 flag、近期变化、优先事项);Default 空间的兼容文件是 `~/ai-now/memory.md` | 后台任务,用户也可直接编辑 | 连接的 AI 启动时读取 | Markdown 文件;每个 Space 各有一份 |
| Context Bundle | 展示/编辑"连接的 AI 启动前会拿到什么":用户 Profile + AI Identity + 可用 Memory 范围 + Rules + Working Memory | 用户配置 + 系统汇总 | 受支持连接器在会话启动时读 | "不是新的记忆类型,不索引、不嵌入" |
| Rules / AI Identities / Spaces | 常驻行为规则;长期 Agent 的身份与默认空间;可选的记忆隔离"通道" | 用户 | 连接的 AI | 随数据导出 |
| Skills | 从重复工作方式学到的流程 | 后台建议 + 用户确认 | AI | 可导出的 skill bundle |

- 存储位置【文档明说】:桌面版 macOS `~/Library/Application Support/NowledgeGraph/`(数据:DB/索引/日志),配置 `~/Library/Application Support/co.nowledge.mem.desktop/`,用户工作区 `~/ai-now/`,CLI 客户端配置 `~/.nowledge-mem/config.json`;Windows `%LOCALAPPDATA%\NowledgeGraph\`;Linux `~/.local/share/NowledgeGraph/`(含 `nowledge_graph_v2.db/` KuzuDB 图库、`search_index/` LanceDB 向量+BM25 索引、`db_version.json`),可用 `NMEM_APP_DATA` 覆盖(llms-full 的 server-deployment 与 troubleshooting 章节)。文档的 API 部分还提到把 Message 内容迁入 SQLite 的"legacy Kuzu Message"迁移端点,即消息内容可能在 SQLite 而非图库里——版本相关,具体以哪个为准**未核实**。
- 生命周期:Memory 有 active / archived / removed 三态(https://mem.nowledge.co/docs/concepts/memory-lifecycle)。可选的 Spaces 把 Memories/Threads/Library/Working Memory/AI Now 分成独立通道,**实体图保持全局**(`/docs/spaces`)。Team/Cloud 工作区另有"Only me / 共享 Space"权限模型,本调研不展开。

### 2.2 写入路径

- 【文档明说】入口:Timeline 输入(AI 判别意图:想法→Memory、问题→回答、URL→抓取、文件→解析);浏览器扩展 Auto-Capture/Manual Distill;thread 蒸馏(每条抽出的 Memory 有独立标题/标签/重要度;超大线程走"Smart Background Distillation");连接的 AI 工具(专用连接器教 Agent 何时 recall/distill/add/update;或直接 MCP `memory_add`/`memory_update`);CLI `nmem m add`;REST `POST /memories`(`/docs/memories`、`/docs/threads`)。创建时自动生成标题,自动打 2–4 个标签并复用已有标签。
- 【文档明说】Proma 专线:
  - `UserPromptSubmit` 与 `Stop` 两个 hook 都跑 `save-to-nmem.py`:先把"当前 Proma 会话"**持久入队**(`nmem` 的 enqueue,确认 `status == "enqueued"` 才算成功,否则本次捕获跳过),再由 Mem 侧写成 thread:`thread_id = proma-<session_id>`,`source = "proma"`,标题 `Proma - <cwd 目录名>`,消息级去重 `deduplicate: true` + `idempotency_key = proma:<session_id>`(`save-to-nmem.py:317-346,412-441`;plugin README "Thread sync")。
  - `PROMA_ALLOWED_WORKSPACES` 可只同步指定工作区,未设置则同步全部;日志在 `~/.proma/logs/nm-hooks.log`。
  - Chat 模式不触发这些 hooks,由 Mem 应用/`nmem t sync --from proma --apply` 读 `~/.proma/conversations/*.jsonl` 导入(Auto-Sync 可对导入后的线程追加新消息)。
  - 把线程提炼成 Memory 是另一步:通过 MCP `memory_add` 或插件自带 skill `distill-memory`/`save-thread` 等由模型决定(见下)。
- 【文档明说】自治程度:`integrations.json` 给 Proma 的标注是 `bootstrap: automatic`、`recall: guided`、`distill: guided`、`threads: automatic-capture`;社区仓库对三档的定义:`automatic` = 宿主/插件通过 hooks 或生命周期强制;`guided` = 包/规则/skill 强烈引导但由模型决定;`manual` = 仅在用户或 Agent 直接要求时发生。同一 README 说"有工具不等于有自主记忆行为"(https://github.com/nowledge-co/community/blob/main/README.md)。
- 【文档明说】确认/审批:Mem 的 Memory 创建本身没有用户确认步骤;`nmem m delete` 默认要求确认(脚本/Agent 场景用 `-f`);后台"合并类"任务(Memory Compaction、Label Consolidation)默认关闭,需用户开启,且"review 后"才合并(`/docs/concepts/background-intelligence`)。在 Proma 里 MCP 工具调用本身是否弹 Proma 的权限确认,取决于 Proma 的权限模式,**未核实**。

### 2.3 读取路径

- 【文档明说/源码里看到(插件)】启动注入:`SessionStart`(matcher `startup|resume`)跑 `read-working-memory.py`:先 `nmem context --source-app proma`(Context Bundle,可带 `--agent-id/--host-agent-id/--space`,来自 `NMEM_AGENT_ID`/`NMEM_HOST_AGENT_ID`/`NMEM_SPACE`),失败回退 `nmem wm read`;结果写进工作区 `CLAUDE.md` 中 `<!-- nowledge-mem:start --> … <!-- nowledge-mem:end -->` 之间的块(带更新时间戳与"规划/写作/决策前先用此上下文,必要时用 `mcp__nowledge-mem__*` 搜索"的提示);若 `CLAUDE.md` 不存在则以 `CLAUDE.md.template` 为底,再没有则用内置极简标题(`read-working-memory.py:126-210`)。文档给出原因:"Proma's current Claude Agent SDK does not reliably inject SessionStart stdout as model context"。该脚本中**未见**对注入文本的长度截断(只看了结构与关键段,全文未逐行审),大小上限**未核实**。
- 【文档明说/源码里看到(插件)】运行中刷新:`Stop` 上的异步 hook(`async: true, asyncRewake: true`)跑 `read-working-memory.py --rewake`:读 `nmem wm read`,有内容则打印 `## Nowledge Mem Working Memory …` 并 **exit 2**(让宿主唤醒 Agent 带上最新提醒),空/不可用则 exit 0 不打扰(`read-working-memory.py:250-261`)。
- 【文档明说】按需检索(MCP):`memory_search`(语义/关键词/图)、`memory_add`、`memory_update`、`memory_delete`、`list_memory_labels`、`read_working_memory`;线程侧 `thread_search`、`thread_fetch_messages`、`search_thread_messages`(`/docs/memories`、`/docs/threads`);插件 README 另提"search, save, status, skills, and KFS tools"。插件自带 5 个 skill:`read-working-memory` `search-memory` `distill-memory` `save-thread` `status`。Proma 前缀为 `mcp__nowledge-mem__*`(`integrations.json` 的 `toolNaming`)。
- 【文档明说】检索机制(`/docs/concepts/search-architecture`):最多 6 路并行——语义(向量)、全文(含 CJK 分词)、实体、社区、标签、图遍历;fast 模式(多数查询 <100ms)跑语义+全文+实体,deep 模式叠加 LLM 意图分类、HyDE、可选 LLM 重排,遇到时间意图或 fast 结果低置信时自动触发;排序以语义相关度为主,衰减分与置信分为次要信号;Crystal 与 EVOLVES 链上的最新版有额外加权,被取代的版本默认不返回,可显式要求历史;结果带 `source_thread_id` 以便回溯原会话;时间查询有 event time / record time 双时间戳,时间只是信号不是过滤器;索引过期时回退到关键词(FTS)检索而不报错。支持按元数据(如 `customer`、`project`)在排序前先缩小范围。
- 【文档明说】Working Memory 是文件(Default 空间 `~/ai-now/memory.md`),每天早晨归档旧的并写新的,新 Memory 到达时会(延迟更久地)刷新;用户可手改(`/docs/concepts/background-intelligence`)。

### 2.4 整合、去重、遗忘

(均【文档明说】,出处 `/docs/concepts/evolves`、`memory-decay`、`memory-lifecycle`、`crystals`、`background-intelligence`、`/docs/threads`)

- **知识演化(EVOLVES)**:新 Memory 保存后(后台,通常一分钟内)与已有的比对,建立四种链接:`replaces`、`enriches`(二者构成版本链,旧版被标为 superseded,日常搜索只返回最新,历史视图/CLI 可查)、`confirms`、`challenges`(二者是证据而非版本,双方保持 active)。矛盾(`challenges`)**只展示、不自动裁决**,由用户选"保留新的/都保留/忽略"。标签沿版本链继承。
- **Crystal**:≥3 个独立来源汇聚才合成;初始未审阅,无排序加成;用户 Confirm 则加权、Dismiss 则重罚、编辑即自动确认;来源变化后标记过期并提议重评,**不静默改写**;区分用户决定与 AI 建议(speaker attribution)。
- **衰减与置信**:每条 Memory 有 decay 分(时间指数衰减,半衰期以周计,含访问频率项)与只增不减的 confidence 分(访问、搜索出现、点击、阅读时长、EVOLVES 边、Crystal 成员等 6 个信号);另有按 importance 设置的"衰减下限"。二者**只影响排序,不会删除**;每日后台任务重算。
- **生命周期**:active(日常召回)/ archived(被取代或被用户退役,仍可经历史搜索找到)/ removed(用户明确删除或忘记,全局消失)。"Nothing moves a memory to removed on its own"。
- **维护任务**(`/docs/concepts/background-intelligence`):每日简报;每周 Crystal 复查、洞察检测;每 3 天(默认)Skill/Rule 建议(规则建议保持草稿直到用户审阅);每周 Memory Compaction(合并已确认的重复)与 Label Consolidation(均需启用,默认关);社区检测;每日 freshness 重算;每 3 天小批量 Memory type review(只改类型归档,不重写文本,仅应用高置信修正);"Memory Maintenance" 仅准备 Timeline 复查,本身不归档/合并/删除/重写;低风险的 fact/event 在复查后可移出日常召回,而 preference/decision/procedure/plan/learning/rule/identity/context **不会被机械归档**,移出日常召回可逆,删除不可逆。
- **护栏**:防抖(同类事件等待并重置计时)、小时/每日 token 预算、质量闸(无产出则静默;Crystal 需 ≥3 来源)、上下文注入有上限,低优先级部分先被裁。
- **去重**:线程捕获用 `deduplicate` + `idempotency_key`(§2.2);Memory 层靠 EVOLVES(`confirms/replaces`)与 Compaction;"最佳集成会教 Agent 先搜索、更新已有 Memory 而不是新建重复"(`/docs/memories`)。
- **版本/审计/撤销**:演化链即版本史;图是"explorable, auditable";Crystal 回溯来源;导出为文本包(§2.5);撤销:移出日常召回可逆、删除不可逆。

### 2.5 用户可见与可控、隐私与隔离

- 【文档明说】界面:Mem 桌面应用——Timeline、Memories(增删改、标签、重要度)、Threads(搜索/过滤来源/置顶/蒸馏)、Library、Knowledge Graph、Context(Preview 显示"某 AI 将收到什么")、Settings → Processing(每个后台任务的 Run 按钮与开关、主开关、预算、用量账本);CLI `nmem`(`m`/`t`/`wm`/`context`/`spaces`…);REST 与 MCP。
- 【文档明说】导出/备份:Settings → Data Transfer,可导出 zip 或文件夹:`manifest.json`、`nodes/*.jsonl`、`relationships/*.jsonl`、`content_store/*.jsonl`、`working_memory.md`、`skills/`、`settings/*.json`(非密钥的 Identity/Rules)等文本包,支持 Merge/Skip/Overwrite 导入;API 密钥、凭据、license 不随导出;搜索索引/嵌入不迁移,导入后重建(`/docs/data-portability`)。另有 OKF 开放格式导出。
- 【文档明说】隐私:"local-first;数据默认在本机;可连接远程 LLM 获得更强处理,但数据不会经过 Nowledge 服务器"(llms-full "Local-First Privacy")。"完全本地模型"页列出仍可能联网的功能:Fast decisions(TypeSafe AI/Nowledge AI 决策调用,独立开关)、同步与远程访问、浏览器连接器/导入、更新/登录/外链、自定义端点在另一台设备(`/docs/fully-local-models`)。后台智能"需要配置一个 LLM"(可远程也可本地)。
- 【文档明说】隔离:Spaces(默认 Default;"shared context for recall"只读取,不搬移记录;实体图全局);AI Identities(只有宿主传入显式 agent id 或稳定 host agent id 时才选中,工具名如 `codex` 只作来源标记);Proma 插件通过 `NMEM_SPACE`、`PROMA_ALLOWED_WORKSPACES` 控制。未找到"无痕模式"的文档说明【未核实】。
- 【文档明说】Proma 侧可控:`mcp.json` 条目 `"enabled": true` 才会被 Proma 注入;设 `PROMA_NOWLEDGE_MEM_ENABLED=0` 可让 hooks 退出(该变量由旧版 Proma 设置,见 §2.0)。

### 2.6 多 Agent / 多会话共享

- 【文档明说】Mem 是跨工具的共享层:同一 Mem 被 Claude Code/Cursor/Codex/Proma 等共用,Working Memory 与 Context Bundle 是共享的"启动卡"。多 Agent 宿主用 AI Identity + Space 区分记忆通道;子进程设 `NMEM_AGENT_ID`,仅在需要覆盖身份默认通道时设 `NMEM_SPACE`(community README)。
- 【文档明说】多设备:"one always-on Mem, many connected clients"(`/docs/sync` 描述),远程用 URL + API key(`/docs/remote-access`);Proma hooks 走本机 `nmem` 客户端配置(`~/.nowledge-mem/config.json`),MCP 走 `mcp.json`,二者须各自指向同一台 Mem(Proma 集成页 "Remote Mode")。
- 【文档明说】并发写入:线程追加有 `idempotency_key` 与消息级去重;Memory 并发创建/更新的锁或冲突策略**文档未见,未核实**。
- 【文档明说】跨会话:Proma 会话被捕获为 thread 后,任意其他连接的工具都可 `thread_search`/`thread_fetch_messages`;`source_thread_id` 把 Memory 链回线程。

### 2.7 已知局限 / 文档明说的注意事项

- 宿主适配:Proma 当时的 Claude Agent SDK "不可靠地把 SessionStart stdout 注入模型上下文",故改写 `CLAUDE.md` 块;`mcp.json` 顶层键必须是 `servers`;`enabled: true` 必需("recent Proma builds skip disabled or missing-enabled MCP entries and their related hooks");MCP/hooks/skills 改动后须重启 Proma;Chat 模式不触发 hooks;远程模式下 MCP 与 hooks 的配置要分别设置;hook 出错时静默(plugin README "Graceful fallback")。
- 本地 MCP 地址 `http://127.0.0.1:14242/mcp` 在把 Mem 切到 Cloud 读取后不再响应,需重新连接(`/docs/data-portability`)。
- 后台智能耗 LLM token,需配置模型;可设小时/日预算;非所有 provider 返回 token 用量,账本可能偏低(`/docs/concepts/background-intelligence`)。
- Proma 的 setup 提示词曾标注:"Windows 用户需在 Git Bash + uv 环境中尝试(实验性,未经 Nowledge 官方验证)"(`MemorySettings.tsx`,`e2ef256c^`)【源码里看到】。
- 提示词注入/记忆过期风险:Nowledge 文档中未检索到专门的"召回内容可能过期或含注入"提示(检索了 `prompt injection|untrusted|stale|hallucinat`,命中均为索引/Crystal 过期);**未核实**。其机制层面的缓解是:矛盾只提示、Crystal 需用户确认、decay 仅作排序。
- 文档版本漂移风险:见 §4。

### 2.8 值得注意的设计取舍

1. **本地优先的图 + 向量/BM25 存储,靠"后台 LLM 流水线"持续加工**(实体抽取、EVOLVES、Crystal、日报)。代价:后台智能必须配置 LLM 并消耗 token,用预算/防抖/质量闸限制(`/docs/concepts/background-intelligence`)。
2. **"不静默丢弃、演化而非覆盖"**:被取代的版本变 archived、保留在图里,删除只能由用户显式触发;矛盾只呈现不裁决(`/docs/concepts/evolves`、`memory-lifecycle`)。代价:存储与图持续增长,显示的计数在 active 与 stored 之间有差异,需要额外的"Memory Maintenance"复查来控制规模。
3. **线程(原文)与 Memory(提炼)两层**:线程由连接器自动整段捕获,Memory 提炼是"引导式"(由模型/用户决定),不是每次自动抽取(`/docs/memories` 的 Memories vs threads;`integrations.json` 的 `distill: guided`)。代价:没被蒸馏的线程只能靠关键词/线程搜索找到,Memory 层的覆盖取决于 Agent 是否按 skill 行动。
4. **通过宿主外部的插件(MCP + hooks + skills + 改写宿主指令文件)接入,而非宿主内置代码。** 代价:强依赖宿主 hook 行为(如 SessionStart stdout 不注入而被迫改写 `CLAUDE.md`);宿主换运行时后适配会失效或需要重写(§0 第 5 点、§2.0 推断)。
5. **隔离是可选的**:默认单一 Default 空间,Spaces 需主动开启;实体图始终全局;Identity 仅在宿主传入明确 id 时启用("Do not fake routing")(`/docs/spaces`、`/docs/ai-context`)。代价:默认情况下所有接入的工具共享同一记忆池。

---

## 3. Proma 本体 vs Nowledge:一眼对比(仅事实)

| 维度 | Proma 本体(HEAD) | Nowledge Mem(经 Proma 插件) |
| --- | --- | --- |
| 存储 | `~/.proma/agent-workspaces/{slug}/` 下的 Markdown 文件 | 图库 + 搜索索引 + 消息存储(Mem 自己的数据目录) |
| 记忆粒度 | 文件/主题;`MEMORY.md` 为索引 | 单条 Memory(有类型/标签/重要度)+ Thread + 图 |
| 写入 | 模型用通用文件工具 + 用户 UI 编辑;prompt 规则约束 | MCP/CLI/API/Timeline;线程由 hooks 自动入队 |
| 读取 | 路径写进提示词,模型按需读;AGENTS.md 由运行时注入 | 启动注入 Context Bundle/Working Memory(写入 `CLAUDE.md` 块)+ MCP 检索 |
| 检索 | 无(Read/Grep 文件) | 6 路混合检索 + 衰减/置信排序 |
| 整合 | prompt/Skill 规则驱动 | 后台流水线(EVOLVES/Crystal/Compaction…) |
| 版本/撤销 | 无;UI 有变更 diff 预览(内存快照) | 演化链、archived 状态、导出;删除不可逆 |
| 范围 | 工作区(项目)级 | Space(可选)/全局 |

---

## 4. 来源之间的出入(以 Proma 源码为准)

1. **运行时**:Nowledge 的 Proma 页与插件 README 写"Proma is built on the Claude Agent SDK",hooks 配置路径 `~/.proma/sdk-config/.claude/settings.json`、转录路径 `~/.proma/sdk-config/projects/**`。Proma 源码:Claude runtime 已退役,Pi 为唯一内核(`agent-session-manager.ts:66,186-215`;`P:README.en.md` 与 `8bec922f`)。(题设线索中的"Claude Agent SDK + pi 适配器"同属此类:`pi-project-instruction-scope.ts` 属 Pi 适配层,Claude SDK 不再是运行时。)
2. **设置卡片位置与版本**:Nowledge 页称"Proma v0.13.0+ 的 Memory 设置里有 Nowledge Mem 卡片"。Proma 源码:卡片在设置的 **Chat 工具** Tab 的记忆区,存在于 0.12.33(`#897`)至 0.16.14,**0.16.15 起已删除**(`#1507`)。
3. **启动块写入哪个文件**:Nowledge 插件写 `CLAUDE.md`(`read-working-memory.py:45`),而 Proma 自己的 setup 提示词(被删前)第 5 步却检查 `AGENTS.md` 中是否有 `nowledge-mem:start`(`nowledge-mem-prompt.md` "Step 5");提示词里 hook 判断变量默认值是 `:-0`、MCP `type` 写 `"http"`,Nowledge 文档里则是 `:-1`、`"streamableHttp"`。也就是说两个一手来源在同一过程上互相不一致。
4. **内置记忆工具**:`integrations.json` 对 Proma 的 `toolNaming.note` 写"Proma also has built-in mcp__mem__ tools for session-level memory"。这与 2026-02 的 MemOS 实现(`82cdbd95`)一致,但 HEAD 中不存在这些工具(`mcp__mem__`/`recall_memory`/`add_memory`/`memos` 无命中;内置 MCP 清单为空)。
5. **DeepWiki 等二手页面**:未用作依据,因而无"二手 vs 源码"的出入需要列出。

---

## 5. 未核实清单

- Proma:`memory/` 是否被存储清理(`storage-service.ts`)的某个类别覆盖或删除;新建工作区是否预置 `AGENTS.md`/`memory/` 内容(只确认 default-skills 会被拷入)。
- Proma:Pi 包(`@earendil-works/pi-coding-agent`)内部——压缩摘要的生成方式与 prompt、`<project_context>` 的具体格式、是否读取 `.claude/settings.json`;未读该包源码。
- Proma:MemOS 记忆代码的删除提交、删除时间(只确认 2026-02-24 引入与 HEAD 不存在)。
- Proma:Chat 模式里 `chat-tool-config.ts:16` 的默认 `memory: { enabled: true }` 是否还有任何运行时含义(`chat-service.ts` 无 memory 命中;疑为遗留配置键)。
- Proma:记忆变更如何与具体"运行(run)"归属(`WorkspaceMemoryChange*.tsx` 的全部逻辑未逐行审读)。
- Proma:商业版 Proma Cloud 是否有云端/团队记忆(仅读了开源 README 的对比表)。
- Proma:是否存在"无痕/不记忆"模式(检索未见,但不能排除未检索到的代码)。
- Proma:未读 `apps/electron/src/renderer` 全部组件与 `apps/cli`,只读了与记忆直接相关的部分;未 clone 全仓库,>400KB 文件、非 ts/tsx/md/json 文件未读。
- Nowledge:Memory 并发写入的锁/冲突策略;消息内容最终存储在图库还是 SQLite(文档两处说法对应不同版本);`read-working-memory.py` 注入内容的长度上限(只审读了结构与关键函数,未逐行);`save-to-nmem.py` 是否能解析 Proma 当前 `~/.proma/agent-sessions/*.jsonl` 格式。
- Nowledge:官方对"召回内容可能过期/含提示注入"的明确提示(未检索到)。
- Nowledge × Pi 版 Proma:hooks/`CLAUDE.md` 路线在 Pi 运行时下实际是否失效,是我基于 Proma 源码做的推断,**未实测**。
- Nowledge 的 MCP 工具在 Proma 里调用时是否触发 Proma 的权限确认。

---

## 6. 一手来源索引

Proma(仓库 `https://github.com/proma-ai/Proma`,快照 `86d9dfb5…`):
- `README.md`、`README.en.md`(记忆/项目/会话章节)、`proma-thinking/proma-2026-q1-thinking.md`、`proma-thinking/proma-2026-q2-q3-thinking.md`
- `apps/electron/src/main/lib/`:`agent-prompt-builder.ts`、`agent-orchestrator.ts`、`agent-workspace-manager.ts`、`agent-memory-refresh-service.ts`、`workspace-memory-change-watcher.ts`、`workspace-memory-window.ts`、`project-instruction-resolver.ts`、`project-instruction-migration.ts`、`agent-session-context-prompt.ts`、`agent-session-manager.ts`、`agent-fork-workspace-copy.ts`、`agent-collaboration-tools.ts`、`config-paths.ts`、`user-profile-service.ts`、`builtin-mcp/default-mcp.json`
- `apps/electron/src/main/lib/adapters/`:`pi-project-instruction-scope.ts`、`pi-resource-loader-overrides.ts`、`pi-agent-adapter.ts`、`pi-mcp-tools.ts`
- `apps/electron/src/renderer/components/agent-skills/`:`WorkspaceMemoryTab.tsx`、`WorkspaceMemoryWindowApp.tsx`、`WorkspaceMemoryChange*.tsx`、`workspaceMemoryInitPrompt.ts`
- `apps/electron/default-skills/`:`knowledge-maintenance/SKILL.md`、`proma-coach/SKILL.md`、`session-cleaner/SKILL.md`、`automation/SKILL.md`
- `packages/shared/src/types/agent.ts`、`packages/shared/src/utils/pi-compaction.ts`、`packages/shared/src/utils/mcp-transport.ts`
- 提交:`82cdbd95`(MemOS)、`87b2814d`(Nowledge 卡片)、`a8b8d186`(工作区记忆 Tab)、`40ebc63c`、`1b89bbd6`(Pi 合入)、`e2ef256c`(删除 Nowledge,含被删文件 `MemorySettings.tsx`、`nowledge-mem-prompt.md` 的父提交版本 `b38980d7`)、`b9ffde53`(删除自动 recall)、`8bec922f`(Pi-only README)、`9d6741c6`、`903e9a61`

Nowledge Mem:
- https://mem.nowledge.co/docs/integrations/proma
- https://mem.nowledge.co/llms.txt 、https://mem.nowledge.co/llms-full.txt (含 concepts、memories、threads、spaces、data-portability、server-deployment、troubleshooting、fully-local-models 各章)
- https://mem.nowledge.co/docs/memories 、`/docs/threads` 、`/docs/ai-context` 、`/docs/concepts` 、`/docs/concepts/background-intelligence` 、`/docs/concepts/evolves` 、`/docs/concepts/memory-lifecycle` 、`/docs/concepts/memory-decay` 、`/docs/concepts/search-architecture` 、`/docs/concepts/crystals` 、`/docs/spaces` 、`/docs/data-portability`
- https://github.com/nowledge-co/community:`nowledge-mem-proma-plugin/README.md`、`CHANGELOG.md`、`hooks/read-working-memory.py`、`hooks/save-to-nmem.py`、`integrations.json`(proma 条目)、`README.md`(autonomy 定义)
