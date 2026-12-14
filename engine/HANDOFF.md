# 引擎（engine/）交接说明

这个目录是手机操作内核从 `loop` 工程合并进来的结果。宿主是 echo-hand 本体，引擎作为独立 Node
进程运行，两者只用 JSON-RPC 说话。**合并后所有引擎开发都在这里进行，不要再回 `loop` 目录改代码。**

## 目录

| 路径 | 内容 |
|---|---|
| `src/` | 引擎全部源码（execution / governance / knowledge / evolution / device / models / trajectory / shared） |
| `scripts/host/engine-main.ts` | 进程入口：stdin/stdout 上的 JSON-RPC |
| `config/` | 宪法规则与公钥（`constitution.json` / `constitution.pub`），引擎启动必需 |
| `doc/` | 引擎设计文档、契约、决策记录 |
| `docs/plans/` | 分阶段实施计划 |
| `eval-dev/m1/` | M1 评测任务集、规程、真机记录（只保留文档与任务集，运行产物未搬） |
| `PLAN.md` / `TASK.md` | 阶段计划与逐项进度（真机证据都在里面） |

## 常用命令

```sh
cd engine
pnpm install          # 依赖（与 echo-hand 一致，独立子包，不用 workspace）
pnpm test             # 608 条
pnpm run typecheck
node scripts/probe.ts <serial>   # 只读看一眼当前屏幕
```

开发期直接跑引擎（宿主会这样启动它）：

```sh
bun scripts/host/engine-main.ts            # 或 node
cd .. && ./target/debug/loopd errand <serial> "<任务>" --app <包> \
  --engine ./engine --model-routes <路由 JSON>
```

## 桌面端切换

在桌面「设置 → 模型 → 手机办事」打开「新手机引擎（实验）」，选择一种模型来源后确认：

- **已配置的供应商**：复用「用哪个模型」里保存的供应商，选择已用模型或填写执行模型 ID。只支持 OpenAI Chat Completions 兼容接口（HTTPS 或本机 HTTP）。任务、界面文字（含输入框内容）和整理结果需要明确同意才能发送；截图默认不发，模型支持看图时可另行勾选。每次新任务从供应商读取当前 Key，不复制到手机模型设置；接口地址变更需重新确认。保存仅校验配置，不发起模型调用。此模式不配置引擎单价，费用请以供应商账单为准。
- **高级：路由 JSON**：继续使用现有文件及其中的共享配置，格式见 `models.example.json`。已有手动配置继续有效；切到应用内模式后仍保留原文件路径，文件内容不变。

无需重启；只影响此宿主之后执行的手机办事（包括配对端发起的任务），不影响已经开始的执行、对话或定时技能。配置失效时请修复或关闭开关，不会自动切换路由。需要中途确认或提交订单时应关闭开关，切回原手机引擎；关闭后保留上次选择。

在桌面应用数据目录里，任务的宿主审计是 `runs/engine-<errand-id>/host-audit.jsonl`，引擎事件是
`runs/engine-<errand-id>/engine/trajectory/account/chat/runs/<run-id>/events.jsonl`。看到 `RunStarted`
才说明引擎完成握手并开始执行；仅出现目录或审计文件不足以证明。轨迹可能含手机画面，请勿公开分享。

## 打包

```sh
sh scripts/build-engine.sh          # 产出 src-tauri/binaries/loop-engine-<triple>
```

`bun build --compile` 产出单二进制，内嵌默认规则原文、公钥和签名，不包含私钥。源码入口仍从 `config/` 读取，职责不变。
在可运行目标二进制的构建机上，`scripts/smoke-engine.mjs` 从空目录发送完整的 `engine.hello`，只有验签通过并返回协议版本才算成功。
`tauri.conf.json` 的 `externalBin` 包含 `binaries/loop-engine`，`scripts/bump-version.sh` 包含 `engine/package.json`。

宿主侧 `crates/loop-core/src/engine_host.rs` 同时认两种入口：有 `scripts/host/engine-main.ts`
就 `node` 跑源码（开发、评测），否则找同目录的 `loop-engine` 二进制（发布）。

## 唯一的接缝

`crates/loop-core/src/engine_host.rs` ↔ `engine/src/shared/protocol.ts`。

协议改动必须两边一起改，并且补上两侧的测试。真机调试里已经漂过两次：弹窗按钮词表、
点击前的页面一致性判定。宿主侧还有一份自己的策略表（`crates/loop-core/src/popups.rs`），
改引擎弹窗规则时同步看它。

## 已知问题（合并时留下，未处理）

1. **引擎测试仍用 `node --test`**，不是 bun 的 test runner。开发机需要 Node ≥22.18；
   发布产物不需要 Node。如果以后要彻底去 Node，先验证 `bun test` 能跑这 608 条。
2. **`@opentelemetry/api` 是显式补的依赖**：`pi-ai` 的传递依赖 `@mistralai/mistralai` 需要它，
   pnpm 的隔离结构下不会自动提升，缺了 `bun build` 会失败。升级 `pi-ai` 后留意这条。
3. 引擎没有自己的 git 历史——`loop` 不是 git 仓库，合并只带来快照。

## 评测资产

`eval-dev/m1/` 里是 M1 的两轮对照资料：`echo-hand-m1-readonly.yaml`（冻结的九条只读任务）、
`正式评测规程.md`、`记录.md`（全部真机证据与归因）、`run-errand.sh`（errand 基线批量脚本）。

2026-12-14 的两轮结果：shadow 5/9 与 4/9，errand 两轮均 8/9，判据 `shadow ≥ errand −3pp`
未达成。差距集中在抖音，原因与后续修复方向见 `记录.md` 末尾。
