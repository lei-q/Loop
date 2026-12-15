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

在桌面「设置 → 模型 → 用哪个模型 → 手机操作」选择供应商及模型，确认任务与界面文字共享，单独选择是否允许截图。保存后新办事使用 `engine/`，不再由对话的 pi / AI SDK 设置选择手机决策方式。OpenAI 兼容及 Anthropic 协议共用宿主供应商设置；密钥不复制到手机模型授权中，地址或模型变化需重新确认。应用内模型单价按元设置，握手时换成美元，回写账本时换回元；无单价时费用估算不完整。

- `models.phone` 是普通设置的唯一手机用途，旧 `explore` 在加载时迁入；原有 `locate` 显式覆盖保留，在高级设置重置后跟随手机。脚本独立定位不受手机任务截图开关控制。
- 已启用的外部文件继续生效。开发者区可选 JSON、关闭新引擎或切换对话实现。编辑「手机操作」并确认后以应用内设置为准，保留文件路径。未确认迁移的兼容用户不被强制切换。配置失效不自动改执行器。
- `crates/loop-core/src/phone_task/mod.rs` 保存任务与历史卡片，`session.rs` 管理新内核的执行事件、人工协助、预算与中止。已发布的 `errand` 表、字段、事件和命令名保留。`legacy.rs` 已删除；桌面、`loopd errand` 与评测都只走新引擎，`loopd eval` 只保留 `--shadow-engine` / `--shadow-batch` 两个入口。定时技能仍走 Rust Runtime，它本来就不经过旧循环。旧版对话仍承担 PDF / 视频兼容。
- 入口收敛后：未配置手机模型时任务直接失败并指向「设置 → 用哪个模型 → 手机操作」，不再静默用旧循环兜底；CLI 的 `--save / --from / --allow` 随旧入口一并移除。
- 发送/发布这类动作：引擎判定为待确认时进程不结束，卡片问「点 / 不点」。点「点」后宿主给网关一次性放行（`grant_any`），再发 `engine.confirm`，引擎只重放被确认的那一个动作；点「不点」以 stopped 收尾。确认等待计入本次运行时限。影子评测与探索仍走只读网关。
- 仍未验证：真机上的发送类任务已验证通过（小红书自己笔记评论：卡片「点」→ `pending.confirm` → 引擎重放 → 宿主一次性放行 → 评论区出现评论）。途中修了三处：「评论 12」不再被当成提交（有焦点输入框才算）、确认方法名是 `pending.confirm`、确认后的提交运行 id 是 `<原运行>-submit`（宿主只放行这一个）。探索模式改走引擎后只读，但不再生成旧版的 playbook 草稿。仍要处理：模型按坐标点发送且不带标签时，引擎守卫不认提交，会被宿主直接拦下并失败（失败是安全的，但任务办不成）；探索模式不再产出旧版 playbook 草稿；`loopd eval` 不能再跑旧基线。
- 桌面审计在 `runs/engine-<任务 id>/attempt_*/host-audit.jsonl`。持久知识库在 `phone-engine/<分区>/knowledge`，轨迹在 `phone-engine/<分区>/trajectory/account/<分区>/runs/<运行 id>/events.jsonl`。分区由手机、目标 App 和关联账号集合生成，不代表能够识别 App 内手工切换的登录身份。轨迹可能含画面，请勿公开。看到 `RunStarted` 才说明开始执行；终态以 `run.finished` 为准。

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
