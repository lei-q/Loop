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

- P2 完整历史导入回读矩阵仍未完成。LOOP thread、message、project、attachment、memory 的稳定映射、digest、批次进度、恢复计划、原批次重试和设置页入口已经完成。
- 附件实体上传与逐文件回读已经接入。线程导入现在把 LOOP 本地附件编码为 Alma `file` parts，并有 16 项历史导出回归。LOOP 仍是附件事实源，尚未做 Alma 侧附件编辑或反向回写。
- LOOP memory 到 Alma memory 的显式单向同步已经接入并按 text/LOOP memory ID 去重。Alma memory 反向回写 LOOP 尚未接入。
- P4 手机 runtime 已完成第一阶段切换。`alma-mcp` 任务会启动 Alma 回合，Alma 只能通过 thread/task-bound LOOP 手机 MCP 工具工作。Host 在 Alma runtime 下使用新的 `engine_host::android::execute_native`，直接由 LOOP `Device` 执行 observe、locate、wait、diagnose、scroll、navigate，并把 `executor=loop-native` 和 `runtime=alma-mcp` 写入回执。滚动动作必须匹配当前帧已观察到的可滚动容器。`loop_run` 在 Alma runtime 下 fail-closed，不能绕过任务绑定回到旧 engine。`legacy-engine` 仍保留旧 `engine_host::android::execute`。SMA 已完成第一阶段接入，Alma 可通过 thread-bound `loop_sma_task` 启动已登记任务，LOOP 继续负责 SMA 脚本、账号绑定、手机租约和业务回执。SMA 的完整暂停/恢复、审批接管、旧 engine 下线、完整人工中断恢复和真机任务集尚未完成。
- Alma Task 子 Agent 的 status/resume/stop API、thread 归属校验和 packaged route/background Task contract 已通过。人工中断后的完整 resume lifecycle 尚未完成。
- packaged computer 多进程 computer_start fixture 尚未稳定化。
- 真实平台账号浏览器登录、发布核验和多平台选择器验收尚未完成。
- 云机、relay、移动端统一 Alma 调度尚未完成。
- 下一 Alma 版本升级、回退和完整兼容矩阵尚未演练。

## 下一主线顺序

1. 完成 P0 全矩阵并保持 release packaged contract 全绿。
2. 优先进入 P2 线程历史/数据代迁移主线，先完成 LOOP thread、message、project、attachment、memory 的稳定映射与回读，再做完整历史导入和重启校验。
3. 继续 P4 手机主线，迁移 SMA、审批接管、人工中断恢复和结果证据矩阵，最后关闭旧手机 engine 路径并重跑真机任务集。
4. P3、P5、P6 扩大工具、运营和远端覆盖，期间不改变 LOOP 产品边界。

