# Loop · 实施计划 IMPL_PLAN

> 日期：2026-11-17。前提：1 人 + AI、本地优先、只做小红书。技术方案见 `TECH_DESIGN.md`，范围与验收见 `MVP.md`。本文取代 PLAN.md 的团队排期与里程碑 M0–M1。

## 一、周计划（1 人 + AI，约 9 周）

| 周 | 产出 | 完成标准 |
|---|---|---|
| **W0 地基** | 首次提交现有代码；拆 Cargo workspace，迁设备层到 `loop-device`；`observe/act` API；SQLite 新 schema + 迁移 | 调试页能对任意手机 observe 出截图+UI 树（记录耗时） |
| **W1 运行时 + 网关** | YAML 脚本解析与执行器、选择器匹配、断言、run_step 落盘；网关（提交令牌与提交按钮拦截、只能由你检测、接管拒绝）；TS Agent 进程骨架（JSON-RPC、router、ledger）；`locate` 看屏幕兜底 | 手写 `xhs.morning_check` 在真机跑通；故意改坏选择器后兜底成功并产生待审补丁；无令牌点「发送」被网关拒绝 |
| **W2 读数据 + 探索** | `explore` 能力（调试页试走并起草脚本）；`xhs.read_stats`（粉丝+最近 10 条赞评藏，万/千解析）；snapshot、比平时 | 5 部手机 07:30/19:30 读数准确率 ≥ 95%（人工核对 20 条） |
| **W3 编排与恢复** | 每手机 actor、优先级、checkpoint 抢占、atomic 与提交不可抢占、作息时区、切换间隔、重试熔断、Ask；接管/交还；崩溃后按进度标记续跑 | 接管响应 < 200ms；交还或杀掉 Agent 进程后按进度标记续跑且不重复提交；连续失败 3 次生成 Ask |
| **W4 回评论** | `xhs.reply_comments`、dumpsys 通知触发、回复生成（人设/记忆/示例）、敏感分类、信任度与确认流、确认后的发送 Run | 先给我看模式下 30 分钟内出第一批草稿；确认后真实发出并校验成功；同一评论不会回两次 |
| **W5 发布** | 素材推送（复用 batch_push + 媒体扫描）、caption、`xhs.publish`（atomic + commit）、同机错开、发布后 2h 高频读数与爆了 | 拖图→写文案→确认→按时发出；人为模拟高互动触发 hot |
| **W6 养号+学习** | `xhs.warmup`（浏览/点赞/关注，关注走 commit，随机节奏、时长上限）；每日一句话；学习闭环（改了/不发→记忆；这一步不对→待审补丁） | 养号 30 分钟无异常弹窗；纠正后下一次同类评论不再犯；补丁合入后同类失败消失 |
| **W7 UI** | 今天、账号 4 页签、手机日程/设备、画中画、轨迹抽屉、对话、设置、首次使用，全部接真实数据 | 关键流程 1–7（见 MVP）可走通；无 UI_SPEC §9 禁用术语 |
| **W8 稳定性** | 5 部手机 7 天无人值守；断流 10 秒内自愈、Agent 进程崩溃重启续跑、adb 掉线重连；打包 Win/mac + 自动更新 | 达到 MVP 验收；交付 3–5 位种子用户 |

依赖顺序：W0→W1→(W2,W3 可交错)→W4→W5→W6；UI 不集中堆到 W7——每周顺手做该周功能的最小界面，W7 统一按 UI_SPEC 打磨。


## 二、关键文件
- 复用：`src-tauri/src/core/{adb,scrcpy,control,h264}.rs`、`src-tauri/src/server.rs`、`src/lib/{stream,h264}.ts`、`src-tauri/resources/scrcpy-server`、`commands.rs` 中 `batch_push/batch_install` 逻辑
- 降级为调试页：`src/App.tsx`、`src/components/{BatchPanel,DeviceScreen,DeviceEditor}.tsx`
- 扩展：`src-tauri/src/core/store.rs` → `crates/loop-core/src/store/`（新 schema）
- 新增：`crates/loop-core/src/{runtime,gateway,runlog,orchestrator,policy,ledger,agent_bridge}/`、`agent/`、`skills/phone/xhs/*.yaml`、`src/pages/*`、`src/styles/tokens.css`

## 三、验证方式
- 每周完成标准即验证点（见第一节），均在真机上演示。
- W2 起每天用自己的 ~10 个号跑「真实账号日」，记录失败、被打扰、看屏幕次数与 ledger 费用。
- 端到端：按 MVP 关键流程（首次使用 → 晨间处理验证码与确认流 → 发一条 → 爆了 → 放手建议 → 看日程 → 纠正）逐条走查。
- 自动化：运行时/选择器、网关（提交拦截、只能由你检测、接管拒绝）、进度标记幂等、调度用 Rust 单测（录制的 UI 树 XML 夹具，不需真机）；Agent 能力用固定截图夹具 + 模型桩测试；脚本改动后在真机复跑 3 次。
