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
- 附件实体上传与逐文件回读已经接入。LOOP 仍是附件事实源，Alma 附件尚未绑定回写到 Alma thread/message 的完整展示模型。
- LOOP memory 到 Alma memory 的显式单向同步已经接入并按 text/LOOP memory ID 去重。Alma memory 反向回写 LOOP 尚未接入。
- P4 手机任务从旧 engine 切到 Alma 尚未完成。 已能通过 Host 登记 phone_task、执行 thread/task-bound 只读和受限动作、回读状态、接收人工回答、恢复任务并以 receipt 门禁写入终态。底层手机动作仍由 LOOP engine_host/TaskSession 执行，SMA、旧 engine 下线和默认 executor 切换尚未完成。
- Alma Task 子 Agent 的 status/resume/stop API、thread 归属校验和 packaged route/background Task contract 已通过。人工中断后的完整 resume lifecycle 尚未完成。
- packaged computer 多进程 computer_start fixture 尚未稳定化。
- 真实平台账号浏览器登录、发布核验和多平台选择器验收尚未完成。
- 云机、relay、移动端统一 Alma 调度尚未完成。
- 下一 Alma 版本升级、回退和完整兼容矩阵尚未演练。

## 下一主线顺序

1. 完成 P0 全矩阵并保持 release packaged contract 全绿。
2. 优先进入 P2 线程历史/数据代迁移主线，先完成 LOOP thread、message、project、attachment、memory 的稳定映射与回读，再做完整历史导入和重启校验。
3. 随后进入 P4 手机任务从旧 engine 切到 Alma，先迁只读 observe、locate、wait，再迁受限 action、SMA、审批、接管和结果证据，最后关闭旧手机 engine 路径并重跑真机任务集。
4. P3、P5、P6 扩大工具、运营和远端覆盖，期间不改变 LOOP 产品边界。

