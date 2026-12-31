# LOOP x Alma 当前改造状态

本文只记录当前仓库和已执行回归能证明的事实。

## 产品边界

| 领域 | 当前结论 | 证据 |
| --- | --- | --- |
| 产品界面 | LOOP UI 是唯一产品界面，设置页显示 Alma harness | src/loop/pages/settings/General.tsx、src/loop/pages/settings/Mcp.tsx、src/loop/pages/settings/Hooks.tsx |
| 业务事实 | LOOP SQLite、业务规则和 task 状态机继续由 LOOP Host 管理 | crates/loop-core、src-tauri/src/loop_cmds.rs、src-tauri/src/computer_task_cmds.rs |
| 通用 Agent harness | Alma sidecar 提供线程、模型回合、memory、Skills、MCP、Hooks、Task、handoff 和审批 | crates/alma-client、src-tauri/src/alma |
| 执行器 | 手机、浏览器和电脑动作继续经过 LOOP executor 与 Host gateway | crates/loopd、src-tauri/src/android_bridge.rs、src-tauri/src/browser、src-tauri/src/computer_task_cmds.rs |

## 已有强证据

- Alma v0.4.3172 packaged capability matrix 通过 7/7。
- Alma Skill tool 两轮 packaged roundtrip 通过。
- LOOP Host Skill tool roundtrip 通过。
- LOOP Host 普通 Alma chat 通过。
- Alma handoff question 和 approval UI 闭环通过。
- Alma Task 子 Agent packaged roundtrip 和 LOOP Host acceptance 通过。
- Chrome/Edge DevTools browser workflow 通过。
- Alma browser owner-scoped MCP acceptance 通过。
- Android、domain、browser、computer MCP thread-bound 契约已通过。
- computer_start JSON-RPC 到 authenticated Host bridge 通过。
- Host routed computer read-only acceptance 通过。
- pnpm build、cargo check、Alma lock/target gate 通过。
- LOOP 命令契约双向审计通过。

## 当前发布门禁

release workflow 在 native runner 执行全部 packaged_ Alma contract tests，而不只执行进程启动 smoke。门禁覆盖基础 server、handoff、approval、Task、Skill 和 hooks。

命令契约审计当前结果：343 条唯一命令、176 条远端登记项、177 条 dispatch 注册项，重复、缺失和反向遗漏均为零。

## 仍未完成

- P2 线程历史/数据迁移已进入显式导入切片。新建 Alma thread 的首轮上下文会注入稳定的 LOOP 历史 id、role、text、at 字段，并以 alma_history_sync 记录 digest。LOOP 业务库 thread 可转换为 Alma import thread，并由 Harness.import_thread_history 仅对已有 Alma 映射的 thread 执行正式 /api/data/import，成功后更新 alma_history_sync。该操作目前不自动触发，完整历史消息、项目、附件、记忆和业务记录的 import/回读矩阵仍未完成。
- LOOP projectId 已纳入 Alma scope，项目切换会进入独立 workspace，避免跨项目复用同一 memory 边界。项目实体本身仍由 LOOP 业务库维护，Alma 只接收 scope 隔离，不成为项目事实源。
- P2 迁移计划现在同时记录 projectId、项目名称/描述 digest 和已同步 project digest。项目背景变化会重新标记线程需要同步，导入成功记录仍由 LOOP 业务库维护。
- P2 迁移计划还记录附件元数据 digest。附件变化会重新标记线程需要同步，但 Alma 附件实体上传/回读 API 尚未接入，因此 `attachmentsPending` 仍保持真实状态，不把附件审计误报为已迁移。
- Alma `/api/attachments/file` 已封装并通过 packaged upload contract，返回 filename/filePath/size。LOOP 线程本地附件到 Alma 的显式迁移入口仍待接入。
- 新增 `loop_alma_import_thread_attachments` 显式附件迁移入口，逐文件返回 imported/errors，遇到本地文件缺失或读取失败不会误报成功。
- 附件同步状态已持久化到 `alma_attachment_sync`，按 thread/message/local path 去重，记录 Alma filename/filePath/size 和错误，可重复执行时跳过已 imported 文件。
- Host 新增 `alma_attachment_sync_status` 回读入口，可按 thread 查询每个本地附件的 Alma 回执和错误。
- P2 迁移计划现在同时记录 LOOP user、account 和 loop memory 的 digest。记忆变化会重新标记线程需要同步。记忆实体仍由 LOOP 业务库维护，Alma memory 数据写入/回读 API 尚未接入。
- P2 批量线程导入现在持久化 batchId 和逐线程 pending/imported/skipped/error 进度，可在中断后查询并重试未完成项。
- P2 增加迁移恢复计划 API，直接返回批次统计和 pending/error 重试列表。
- P2 支持使用原 batchId 重试 pending/error thread，重试结果继续写回同一批次。
- LOOP 设置页「更多选项」已提供 Alma 历史迁移面板，可启动待同步话题批次、查看进度并重试未完成项。
- Alma v0.4.3172 memory REST API 已封装，提供显式 `loop_alma_import_thread_memories` 导入入口，并按 LOOP memory ID/text 去重。导入由用户触发，不自动覆盖 LOOP memory。
- LOOP 设置页迁移面板已提供“同步 LOOP memory 到 Alma”按钮，并显示 imported/skipped 结果。
- LOOP 设置页迁移面板已提供“同步本地附件到 Alma”按钮，并显示上传/失败统计。
- P2 线程历史/数据迁移已进入显式导入切片。新建 Alma thread 的首轮上下文会注入稳定的 LOOP 历史 id、role、text、at 字段，并以 alma_history_sync 记录 digest。LOOP 业务库 thread 可转换为 Alma import thread，并由 Harness.import_thread_history 仅对已有 Alma 映射的 thread 执行正式 /api/data/import，成功后更新 alma_history_sync。桌面现有 loop_alma_history_migration_plan 命令可只读列出每个 thread 的消息数、附件数、attachmentsPending、digest、Alma 映射和 needsSync 状态，并优先排列有历史、未同步且已有映射的 thread。loop_alma_import_thread_histories 提供显式批量执行，逐条返回 imported、skipped 或 error，不因单条失败吞掉整批。附件目前只做待迁移审计，不把本地路径直接发送给 Alma。该操作目前不自动触发，完整历史消息、项目、附件、记忆和业务记录的 import/回读矩阵仍未完成。
- P4 手机任务从旧 engine 切到 Alma 尚未完成。当前已在设置视图显式暴露 phoneAgentRuntime（legacy-engine / alma-mcp）作为迁移开关状态，默认仍是 legacy-engine。当设置为 alma-mcp 时，主对话跳过旧的本地 device_query shortcut，进入 Alma MCP planning 路径。Alma 可通过 LOOP Host 登记标准 phone_task，任务进入现有 executor 和 TaskSession 生命周期，并通过 thread-bound 工具读取状态、steps、question、result、error 和 Android receipts，提交人工回答或请求继续恢复。只读 Android MCP 回执（devices/observe/locate/wait/diagnose）已归一并持久化到 alma_phone_receipt，受限 scroll/navigate 已纳入 destructive 工具契约，结果未知会保留为待核验证据。旧 engine、SMA、完整受限 action 执行验收和默认 runtime 切换仍未完成。
- 当 `phoneAgentRuntime=alma-mcp` 时，LOOP Host 在登记手机任务前强制执行 Alma capability negotiation。能力不完整时任务登记失败，不会静默回退旧 runtime。
- 设置页会显示本机 Alma bundle readiness，未构建 bundle 时提示任务登记会被 capability gate 拒绝。
- 当前 phone task 的 runtime 归属已持久化到 `alma_phone_task_runtime`，并在任务状态回读中返回。现阶段 `alma-mcp` 表示 Alma planning/MCP 控制路径，底层手机动作仍由 LOOP engine_host/TaskSession 执行，不能误报为旧 engine 已下线。
- `alma-mcp` 模式下 SMA 任务会被明确拒绝，不会静默回退 legacy SMA executor。SMA Alma runtime 迁移完成前保持 fail-closed。
- SMA runtime 分流已抽成纯策略函数并覆盖 Alma/legacy/do 三种组合回归。
- 所有 phone_task executor 入口都会补写 runtime 归属，包含旧卡片启动和 Alma Host 注册，避免历史任务状态回读缺少 runtime。
- `alma-mcp` 任务启动时会在 LOOP history 记录 `runtime=alma-mcp`、`executor=loop-engine-host`，显式保留 Alma planning 与 LOOP 实际动作 executor 的边界。
- `alma-mcp` Host 注册不会自动启动 legacy phone executor，避免 Alma MCP 与旧执行器双重占用同一手机。
- LOOP UI 任务卡启动入口也遵循同一规则：`alma-mcp` 只登记任务，`legacy-engine` 才自动启动旧 drive。
- `alma-mcp` 新增 `loop_phone_task_finish` 证据门禁，只有同话题任务存在绑定 phone receipt 时才能写入 done/failed 终态。
- 已补 executor 回放测试：Alma MCP 任务不产生 legacy run_id，绑定 receipt 后才可写入 done 和结果。
- `alma-mcp` 新增 `loop_phone_task_action`，仅允许 scroll/navigate 受限动作，经 LOOP Host 校验 task、设备和应用后调用 Android bridge，并写入绑定 receipt。
- `alma-mcp` 新增 `loop_phone_task_read`，统一通过 Host 执行 observe/locate/wait/diagnose，并将只读证据绑定到指定 phone task。
- Host phone read/action 结果会同时写入 `alma_phone_receipt` 和 LOOP `errand.steps/history`，不再只有旁路 receipt。
- 已补只读 loop 工具契约测试，受限 scroll/navigate 不会进入 phone_task_read。
- 已补 Host 回归：legacy runtime 和设备不匹配时均拒绝受限动作。
- Android 受限动作回归确认 `outcome_unknown`/`device_offline` 不会被视为成功证据。
- 已补 Host 回归：无 receipt 的 Alma task finish 会被拒绝，写入绑定 receipt 后才允许 done。
- Alma Task 子 Agent 已增加 thread-bound status/resume/stop Host 工具，底层复用 Alma v0.4.3172 的 `/api/agents/tasks/:taskId`、`/resume` 和 `/api/subagents/:taskId/stop`。上游契约中 running resume 返回 409，缺少 parent context 也返回 409，LOOP 不自行伪造恢复上下文。独立 packaged stop/resume/restart 生命周期回归仍待补齐。
- LOOP MCP recovery 工具已补 taskId 参数契约测试，缺少 taskId 会在 Host 调用前拒绝。
- packaged Alma route contract 已验证 status/resume/stop 三个 Task recovery endpoint。
- packaged Alma contract matrix 当前为 10/10，包含 foreground Task、background Task stop/status 和 Task recovery route contract。人工中断后 resume lifecycle 仍待覆盖。
- packaged background Task fixture 已能真实创建 taskId、回读 status，并验证 stop 在任务已自然结束时返回上游定义的 `is not running` 409。完整人工中断后 resume lifecycle 仍待覆盖。
- Task fixture 已改为显式 background 参数，不再使用进程级环境变量，避免 foreground/background packaged tests 互相污染。
- Host recovery 会先回读 Task detail 并校验 parentThreadId，跨话题 Task 不允许 status/resume/stop。
- packaged Alma 到 loopd 到 Host 到 computer task 的完整多进程 computer_start fixture 仍需稳定化。Host、MCP 和 Codex 各层已有独立强证据。
- 真实平台账号下的浏览器登录、发布核验和多平台选择器验收尚未完成。
- SMA、云机、relay、移动端统一 Alma 调度尚未完成。
- 下一 Alma 版本升级、回退和兼容矩阵尚未实际演练。

## 下一主线顺序

1. 完成 P0 全矩阵并保持 release packaged contract 全绿。
2. 优先进入 P2 线程历史/数据代迁移主线，先完成 LOOP thread、message、project、attachment、memory 的稳定映射与回读，再做完整历史导入和重启校验。
3. 随后进入 P4 手机任务从旧 engine 切到 Alma，先迁只读 observe、locate、wait，再迁受限 action、SMA、审批、接管和结果证据，最后关闭旧手机 engine 路径并重跑真机任务集。
4. P3、P5、P6 扩大工具、运营和远端覆盖，期间不改变 LOOP 产品边界。

