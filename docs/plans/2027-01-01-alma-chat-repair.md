# Alma 对话与手机登记修复实施计划

**目标：** 同一条对话从点名、工具发现、登记到结果展示始终保留用户选定的账号、手机和平台，清理和错误反馈可验证。

**架构：** LOOP 数据库是绑定关系的来源。Alma 读取当前资源与本地工作区规则；宿主在登记前独立核对目标。前端将模型正文与处理状态分开渲染。使用 Rust、SQLite、React、TypeScript 与 Vite mock。

## 并行任务与验收

1. `src-tauri/src/alma/mod.rs`、`crates/alma-client/src/`：模拟清理阶段服务退出，区分已结束实例与真实错误；检查并发租约的恢复顺序和临时模型清理。
2. `src-tauri/src/loop_cmds.rs`、`src-tauri/src/alma/`、`crates/loop-core/src/phone_task/`：创建小红书账号话题，传入同手机抖音包名和错误手机，断言不落任务；正确包名应保留账号。复验新话题、追问、插入消息与普通未绑定任务。
3. `src/loop/pages/Chat.tsx` 和正文组件：用流式与历史消息验证段落、代码、图片和宽表；确认失败图片、危险链接、窄屏和深浅主题可读。
4. `crates/alma-client/src/turn.rs` 和对话进度组件：回放技能、工具、技能、工具；展开和底栏各只列一次，保留真实工具调用和失败。关闭详情后仍能继续输入。
5. `src-tauri/src/alma/`：核对 Alma 的加载规则，验证工作区中文约束及旧话题重用，保留用户文件和明确语言选择。
6. `src-tauri/src/lib.rs`：验证普通和带能力凭证的登记请求均只传业务字段，保留签名、话题、未知字段检查。用隔离夹具，不发起真实任务。

## 联合检查

运行 `cargo test -p loop-core --lib account_topic_phone_task`、`cargo test -p echo-hand --lib`、`cargo test -p alma-client --lib`、`cargo test -p loopd --bin loopd loop_mcp`、前端测试及 `pnpm build`。使用 `loop-ui` 的 `?mock` 入口核对选中对象、发送、进度、回复及离开返回。执行 `cargo build -p echo-hand -p loopd`，不重启现有进程，不发布。
