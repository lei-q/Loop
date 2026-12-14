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

## 打包

```sh
sh scripts/build-engine.sh          # 产出 src-tauri/binaries/loop-engine-<triple>
```

和 `build-agent.sh` 同一套路：`bun build --compile` 成单二进制，构建后发一条 `engine.hello`
冒烟请求，答不上来就不让打包。`tauri.conf.json` 的 `externalBin` 已加 `binaries/loop-engine`，
`scripts/bump-version.sh` 已包含 `engine/package.json`。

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
3. **宪法配置的查找路径**：引擎从宿主下发的 `dataDir` 下加载 rulebook；`config/` 是开发期
   默认。打包后若要带默认规则，需要确认 `dataDir` 的初始化逻辑。
4. 引擎没有自己的 git 历史——`loop` 不是 git 仓库，合并只带来快照。

## 评测资产

`eval-dev/m1/` 里是 M1 的两轮对照资料：`echo-hand-m1-readonly.yaml`（冻结的九条只读任务）、
`正式评测规程.md`、`记录.md`（全部真机证据与归因）、`run-errand.sh`（errand 基线批量脚本）。

2026-12-14 的两轮结果：shadow 5/9 与 4/9，errand 两轮均 8/9，判据 `shadow ≥ errand −3pp`
未达成。差距集中在抖音，原因与后续修复方向见 `记录.md` 末尾。
