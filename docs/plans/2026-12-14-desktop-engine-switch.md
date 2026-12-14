# 桌面端新引擎开关 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在「设置 → 环境与云机」增加「新手机引擎（实验）」开关，不必手改 `settings.json` 即可切换手机办事的执行路径。

**Architecture:** 桌面 Tauri 设置命令负责读取状态、验证并保存选择；办事入口在开始执行时用同一套配置逻辑决定走旧路径还是独立引擎。引擎仍通过现有 JSON-RPC 边界运行，此改动不改协议、不放宽动作策略，也不变更对话引擎或定时技能。

**Tech Stack:** React、TypeScript、Tauri 2、Rust、现有 Loop 界面组件和浏览器 mock。

---

## 产品行为与验收面

- 未配置时默认关闭。已通过 `engine` 和 `engineRoutes` 手动启用的用户保留原行为；首次通过界面关闭后，显式 `false` 优先，保留路径以便重新开启。显式启用但配置失效时，提示修复或关闭，不在一次任务内自动换执行器。
- 设置区左侧为名称及当前引擎，右侧为既有 `Toggle`；下方只在需要时显示路由选择、确认和错误。复用现有 `card`、`row2`、`form`、`dim`、`src` 和主题变量；无新配色、无动画、不和「对话引擎」用同一组控件。
- 仅桌面可更改。开启前选择现有路由 JSON，或继续用已设置的文件；提示视觉路由可能把截图及界面文字发送给所配置的模型服务，配置和轨迹留在本机。用户确认后才保存，不从旧工程偷选路由，不复制或回显 API Key，不调用模型来验证表单。
- 产品范围写明为「之后开始的手机办事」，包含通过配对端发起但仍由此宿主执行的办事；不切换正在跑的任务，不承诺实验引擎有与旧路径同样的人工确认、接着做和交易能力。回滚只需关闭开关。
- 待确认的验收面：①桌面设置读取／保存（包含开启前验证和关闭后保留配置）；②宿主执行路由（包含旧配置兼容、显式关闭优先、损坏配置报错）；③「环境与云机」界面交互（包含默认关闭、说明、取消和错误反馈）。不依赖真实手机、账号或外部模型完成这一轮验证。

### Task 1: 宿主执行选择与配置保存

**Files:** 新建 `src-tauri/src/phone_engine_settings.rs`；修改 `src-tauri/src/lib.rs`、`src-tauri/src/errand_cmds.rs:70-120`、`src-tauri/src/settings_cmds.rs`。测试与配置模块同文件，使用临时目录中的假入口和无效域名路由，不读用户设置。

1. 先写路由选择测试，覆盖空配置走旧路径、完整旧配置保持启用、显式关闭优先、显式开启但缺路由报告错误。执行 `cargo test -p echo-hand --lib phone_engine_settings`，先确认缺少实现时红灯，再补最小实现。
2. 将以下规则收口到新模块；用 `PathBuf` 传路径，不拼装 shell 命令：

   ```rust
   fn path_value(s: &Settings, key: &str) -> Option<PathBuf> {
       s.extra.get(key).and_then(Value::as_str)
           .filter(|v| !v.trim().is_empty()).map(PathBuf::from)
   }

   fn enabled(s: &Settings) -> bool {
       match s.extra.get("experimentalPhoneEngine") {
           Some(value) => value.as_bool() == Some(true),
           None => path_value(s, "engine").is_some() && path_value(s, "engineRoutes").is_some(),
       }
   }
   ```

   启用时，引擎目录优先用已有的 `engine`；没有时，开发构建用仓库 `engine/`（由 `repo_dir()` 定位）、安装包用当前可执行文件的同级目录。入口判断与 `engine_host::run_task` 保持一致：源码为 `scripts/host/engine-main.ts`，打包为 `loop-engine` 或 `loop-engine.exe`。路由从 `engineRoutes` 读取；检查绝对路径、本地文件可读、合法 JSON、明确的 `consent`、可用的 `execution_decision` 或 `default` 及其 endpoint。引擎握手仍是完整 schema 校验和签名验证的最终入口。解析错误只返回固定原因，不打印文件内容或密钥。
3. 再写设置保存测试：无效路由或缺少显式确认时不落盘；成功打开和关闭可从配置文件再次读取；关闭保留路径及其它设置。使用 `settings::load` 和 `settings::save`（原子写入），不在读取失败时以默认配置覆盖原文件。两个命令以 `loop_phone_engine_settings`／`loop_set_phone_engine` 注册到 `generate_handler!`，不加到配对端的 `dispatch` 表。
4. `drive_with_engine` 在观察或启动目标 App 之前解析选择：关闭返回 `false`；开启时消费已验证的 `root`、`routes`，配置错误写任务失败并返回 `true`。继续用 `ShadowPolicy::batch` 和相同的轨迹输出位置；不把任务的支付／提交授权传给影子入口，也不改接管逻辑。复跑 `cargo test -p echo-hand --lib phone_engine_settings`，期望全绿。

### Task 2: 桌面开关与错误反馈

**Files:** 修改 `src/loop/pages/settings/Env.tsx`、`src/loop/api.ts`、`src/loop/mock.ts`；新建 `src/loop/pages/settings/PhoneEngineCard.tsx`。

1. 先在现有 `/?mock` 预览约定下验证当前页面没有开关。加入类型和 API，不通过已有的远程 `loop_settings` 返回路由路径：

   ```ts
   export interface PhoneEngineSettingsView {
     enabled: boolean;
     routesPath: string | null;
     error: string | null;
   }
   // loop API 内：
   phoneEngineSettings: () => invoke<PhoneEngineSettingsView>("loop_phone_engine_settings"),
   setPhoneEngine: (enabled: boolean, routesPath: string | null, acknowledged: boolean) =>
     invoke<PhoneEngineSettingsView>("loop_set_phone_engine", { enabled, routesPath, acknowledged }),
   ```

2. `Env.tsx` 只在 `getTransport() === tauriTransport` 时放入 `PhoneEngineCard`，使用既有 `Toggle`。开关状态由宿主返回值决定：打开先显示路由文件输入／选择与开启确认，取消不写配置；关闭无需路由可用；请求期间禁用重复操作，失败保留此前状态并给出原因。用现有 Tauri 文件选择器，限制显示 `.json`，正确处理取消；不把 API Key 放进表单或 toast。
3. mock 支持读取、保存和无路由报错，测试数据不包含真实路径或密钥。用 Browser Preview 打开 `/?mock` →「设置 → 环境与云机」，核对关闭、打开前确认、确认后开启、关闭和切页后状态。再用缺路由的输入验证错误，检查键盘焦点和长文件路径不撑破卡片。
4. 执行 `pnpm build`（预期 TypeScript 及 Vite 构建成功）、`cargo test -p echo-hand --lib`（预期现有宿主和新测试均通过）、`git diff --check`（预期无输出）。新 worktree 不含忽略的 sidecar 和依赖，若缺失按仓库脚本准备；不要启动真机任务或开启用户的真实配置。

### Task 3: 文档与交付

**Files:** 修改 `engine/HANDOFF.md`，补充桌面开关位置、适用范围、如何关闭，以及 `runs/engine-<errand-id>/host-audit.jsonl`、`engine/trajectory/account/chat/runs/<run-id>/events.jsonl` 的核验方式。只有看到 `RunStarted` 等引擎事件才说明握手后真正进入执行；仅存在目录不算。无需改动协议、发版号或用户设置。

验证完报告：浏览器里验证了什么、Rust 测了什么、原生端真机是否验证。未得到提交授权时不执行 `git commit`，不推送。