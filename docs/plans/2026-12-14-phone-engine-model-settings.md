# 手机引擎接入模型页 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 用户能在桌面「设置 → 模型 → 手机办事」独立开启实验引擎，直接使用已保存的供应商和指定的执行模型；原有 JSON 路由继续可用。

**Architecture:** `phone_engine_settings` 统一读取、校验、保存并解析手机办事配置。普通模式在每次新办事开始时从宿主设置解析供应商凭据，组装现有的 `engine.hello.modelRoutes`；高级模式继续加载已有 JSON。对话引擎、配对端权限、调度和动作安全策略保持原样。

**Tech Stack:** React / TypeScript、Tauri 2 / Rust、Node `engine/`、现有 JSON-RPC 和 Vite mock。

---

基于 `eb67a80`。本计划不包含自动启用、改写用户实际配置、调用真实模型、发布或提高手机动作权限。测试接缝：Rust 设置模块的 `save_choice` / `resolve`、真实引擎的 `engine.hello`、桌面 `/?mock` 设置页。执行时先确认这些接缝，再写测试。下文的提交点只在用户授权提交时执行；默认留在工作树等待审阅。

## 用户看到的行为

- 「模型」页保留 `pi（推荐） / 旧版`。在其下方新增独立的「手机办事」卡片，移除「环境与云机」里的旧卡片。仅桌面显示和更改；用配对手机发起的新办事仍由桌面宿主的选择决定。
- 默认关闭。开启或更换配置时，「使用已配置的供应商」是新用户的默认入口：选供应商、填模型 ID（同供应商已配置的 OpenAI 兼容模型可作为建议），不再填 Key，不需要 JSON。首版不拉远程模型清单、不猜模型是否能看图；提示仅支持 OpenAI Chat Completions 兼容接口，也允许手填目录中没有的 ID。供应商没有可用 Key 或地址时，提示在上方「用哪个模型」先配置；原「在手机上干活」那一行继续管原执行路径，不被这张卡片改写。
- 启用前明确展示目标地址。应用内模式单独确认**界面文字及其整理结果**可随任务发到该服务；**截图另行允许**，默认关闭，只有所选模型支持图像时才打开。首版不提供「只发截图、不发界面文字」的应用内模式：现有规划方在 `engine/src/models/planner.ts:156-187` 除直接控件列表，还会发送输入框内容和跨屏整理结果，不能把 `uiTree: false` 当作“不发界面文字”的承诺。高级 JSON 保留现有格式与行为，界面提示它会读取文件中的模型、地址与共享配置，不承诺关闭某个 JSON 字段就能屏蔽所有衍生文字。
- 已有开关、`engine` 和 `engineRoutes` 不自动迁移或重写。老用户直接看到「高级：路由 JSON」，保留原路径；只有主动选择并确认应用内模式才切换。关闭后保留配置；取消无写入；配置无效时提示修复或关闭，不回退到另一套模型或执行器。
- 应用内模式保存供应商 ID、模型 ID、已确认的地址及共享选项，不保存第二份 Key。原供应商 Key 更新后下次开始的任务使用新 Key；如果地址变了或 Key 缺失，要求重新确认或补齐，不把屏幕数据自动发到新的地址。已开始的任务不变。

### Task 1: 保存后可解析手机执行模型

**Files:** `src-tauri/src/phone_engine_settings.rs:8-121`（实现及同文件 `tests`），`src-tauri/src/settings_cmds.rs:86-100`（桌面命令）。测试用临时目录和假引擎入口。

**Step 1: 写失败测试。** 在临时 `settings.json` 里定义一个兼容供应商（`https://example.invalid/v1`、测试 Key），接现有假入口。调用 `save_choice` 保存应用内配置并重读，断言 `resolve` 的 `roles.execution_decision.model` 正确、地址来自供应商、Key 仅出现于返回给宿主的路由而不出现在界面 `View` / 新设置字段中、`chat` / `explore` 路由没被改、`engineRoutes` 仍保留。另断言刷新 Key 后重新解析即使用新 Key。旧测试继续验证关闭优先、缺文件报错、拒绝无确认保存。

**Step 2: 确认红灯。** 新 worktree 如果缺 sidecar，先在仓库根执行 `sh scripts/build-agent.sh` 和 `sh scripts/build-engine.sh`（本机 macOS / Windows 支持的目标；后者自带握手冒烟）。执行 `cargo test -p echo-hand --lib phone_engine_settings::tests::managed_route_reuses_provider_without_copying_key`；首轮预期缺新设置类型或新参数导致编译失败，补最小类型后应在功能断言失败，不把依赖失败当红灯。

**Step 3: 实现设置来源和单一解析接口。**

- 现有 `experimentalPhoneEngine` / `engineRoutes` 不变。增加 `Settings.extra["phoneEngineManagedModel"]`，只在应用内模式时存在，结构示例：

  ```rust
  #[derive(Clone, Deserialize, Serialize)]
  #[serde(rename_all = "camelCase")]
  struct ManagedModel {
      provider_id: String,
      model: String,
      confirmed_base_url: String,
      screenshots: bool,
      acknowledged_at: String,
  }
  ```

- 新开关命令使用一个顶层 `routes` 对象：`{ source: "settings", providerId, model, confirmedBaseUrl, screenshots, shareUiTree }` 或 `{ source: "file", path }`；Rust 用 `#[serde(tag = "source", rename_all = "lowercase", rename_all_fields = "camelCase")]` 的枚举。同步更新 `settings_cmds.rs` 和现有 Rust 测试中的调用，以便本任务可独立编译。`acknowledged` 仍是外层布尔值，启用时必须为真；`routes` 关闭时为 `None`，不改来源及选项。切换到文件时移除 `phoneEngineManagedModel`、保存路径；应用内来源不删 `engineRoutes`。启用时两种来源都用 `resolve` 验证后才落盘。
- `resolve` 先判断开关。字段缺失时调用现有文件校验；字段存在但无效时返回明确错误，不悄悄使用文件。应用内模式从 `Settings.providers` 按 ID 查地址和 Key；拒绝缺失凭据、明显原生 Anthropic 专用供应商（`anthropic` 内建项或明确仅支持 Anthropic 的内建项），不依据品牌或模型名猜其他兼容性。地址用 `reqwest::Url` 解析并规范化（去末尾 `/` 或 `/chat/completions`；禁止 URL 用户名、密码、query、fragment；允许 HTTPS 和本机 loopback HTTP）。保存时比较表单确认的地址与此刻宿主地址，运行前再比对已确认地址；拒绝目的地址变了后的静默外发。模型名去首尾空白、必须非空。时间由宿主生成 `chrono::Utc::now().to_rfc3339()`。
- 使用现有 schema，不新增 `engine.hello` 字段。仅生成 `execution_decision`（不让别的角色隐式使用这条路由）；`vision` 等于用户明确允许截图且确认模型能看图的复选项。正文、思考、超时沿用现有解析默认值；首版不新增价格输入，不把应用账单的人民币单价直接套给 `engine` 的美元价格字段。

  ```rust
  let routes = serde_json::json!({
      "consent": { "uiTree": true, "screenshots": m.screenshots, "acknowledgedAt": m.acknowledged_at },
      "endpoints": { "main": { "baseUrl": confirmed_url, "apiKey": provider.api_key.trim() } },
      "roles": { "execution_decision": { "endpoint": "main", "model": m.model, "vision": m.screenshots } }
  });
  ```

- `View` 返回 `enabled`、`source`、`routesPath`、`error`、可选 `model`（只有 `providerId`、`model`、`confirmedBaseUrl`、`screenshots`）。不要序列化 `EngineConfig.routes` 或返回外部 JSON 内容。已有任务入口 `src-tauri/src/errand_cmds.rs:93` 继续调用同一个 `resolve`，不用复制校验。

**Step 4: 补错误场景并跑绿。** 覆盖无 UI 文本授权、无 Key、非法地址 / 原生不兼容供应商、保存时地址不匹配、保存后地址变化、来源字段损坏、关闭和回开、从应用内切回保留路径、无效保存不改原文件。执行 `cargo test -p echo-hand --lib phone_engine_settings`，预期全部通过。将一个正常的应用内路由结构作为 `engine/scripts/host/engine.test.ts` 的握手 fixture，走真实 `engine.hello` 断言 `schemaVersion: 1`；无需发送 `run.start`。在 `engine/` 下执行 `node --test scripts/host/engine.test.ts`，预期通过且无外部请求。

**Step 5: 提交点（如授权）。** 暂存上面的模块和握手测试，提交「feat(loop): 复用已配置供应商生成手机引擎路由」。

### Task 2: 把手机办事设置接入模型页

**Files:** `src/loop/api.ts:169-178`、`:208-216`，`src/loop/pages/settings/PhoneEngineCard.tsx`，`src/loop/pages/settings/General.tsx`，`src/loop/pages/settings/Env.tsx:1-21`，`src/loop/mock.ts:253-264`、`:729-743`。

**Step 1: 建立预览基线。** 在工作树根安装前端依赖 `pnpm install --frozen-lockfile`。使用 Browser Preview 的 `.claude/launch.json` → `loop-ui`，打开 `/?mock`，进入设置。验收先失败：模型页无「手机办事」，环境页仍有旧开关。若获得提交授权，建议将本任务与 Task 1 合并提交，避免中间版本的桌面命令与前端参数不匹配。

**Step 2: 同步 TypeScript 类型。** 保留两个桌面命令的现有注册位置，不注册到 `src-tauri/src/dispatch.rs`。前端公共的 `loop_settings` 响应保持原样。

  ```ts
  export type PhoneEngineRouteChoice =
    | { source: "settings"; providerId: string; model: string; confirmedBaseUrl: string; screenshots: boolean; shareUiTree: boolean }
    | { source: "file"; path: string };
  // loop 中只传选择和确认，不传凭据或目标覆盖地址。
  setPhoneEngine: (enabled: boolean, routes: PhoneEngineRouteChoice | null, acknowledged: boolean) =>
    invoke<PhoneEngineSettingsView>("loop_set_phone_engine", { enabled, routes, acknowledged }),
  ```

**Step 3: 移动并扩展卡片。** 将 `Env` 的 `getTransport() === tauriTransport` 检查随卡片一起搬到 `General`，传入 `st` 的供应商和模型视图；`Env` 副标题改为「手机连接与云机账号」。保留 `card`、`row2`、`form`、`dim`、`Toggle`，不新造样式主题。打开编辑时按宿主 `source` 恢复表单，没保存过任何来源才默认应用内；切换供应商清空模型、截图和确认；切换来源重新确认。确认前显示实际供应商地址（Rust 保存时验证等价）、任务和屏幕信息共享说明、仅实验和安全限制说明。已有地址发生变化时，不在界面自动替换已确认字段并保存，必须由用户确认。保存或查询状态时防重复提交；有报错保留表单，可取消。文件模式保留手填绝对路径和 `.json` 文件选择器。

**Step 4: 更新 mock 并验证。** mock 只用虚构供应商和路径，模拟两种来源、无 Key 错误、确认和关闭行为。文件选择器对 JSON filter 返回 `.json` 示例，其他既有返回值保留。预览里测试：独立开关不改 pi；选择已配置供应商、填模型、未勾确认不能开启；开启、取消更换、关闭、再开启能看到上次配置；高级 JSON 路径保留；模型页以外没有重复卡片；控制台无新增错误、长路径不会撑破，浏览器截图用于展示。配对端检查用实际 `remoteTransport` 的渲染条件和 dispatch 注册表，不以 `mobile.html?mock` 证明（mock 没有切换 transport）。

**Step 5: 跑绿和提交点（如授权）。** 在根目录运行 `pnpm build`、`cargo test -p echo-hand --lib`，预期通过；若获授权，提交这一到两个通过构建的独立变更，不推送。

### Task 3: 文档与最终验证

**Files:** `engine/HANDOFF.md:36-45`。

**Step 1: 更新操作说明。** 新入口为「设置 → 模型 → 手机办事」，说明复用已配置供应商、界面文字和截图的不同选择、已有 JSON 保留，以及配置不兼容时显式关闭。保持原生模型协议、真机适用范围和轨迹证据说明；不要把 `agent/` 原有账单控制承诺给独立 `engine/` 路径。

**Step 2: 分别验证。** 根目录运行 `git diff --check`（无输出）；`engine/` 先 `pnpm install --frozen-lockfile`，再 `pnpm run typecheck` 和 `pnpm test`（通过）；用 Browser Preview 走模型页并核对截图。依赖文件、宿主协议及动作策略不变。没有用真实供应商、手机或用户配置时明确写出：Rust 验证配置语义、引擎测试验证握手、浏览器验证 UI；没验证真实模型能否调用或真机能否办成。

**Step 3: 提交点（如授权）。** 文档可随功能一起提交，无需新版本号、tag 或 push。
