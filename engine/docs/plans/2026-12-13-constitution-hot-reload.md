# Constitution Hot Reload Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 生效的宪法规则经维护方重新签名后，在同一进程的下一次守卫判定自动切换。

**Architecture:** 启动固定规则路径和公钥，守卫使用前读取规则与签名，仅在配对、结构和习得规则冲突检查都通过时替换快照。网关在副作用前再检查规则代际；旧票据不能执行。无后台计时器、无 RPC 协议改动。

**Tech Stack:** TypeScript、Node.js Ed25519、同步本地文件读取、`node:test`。

---

### 任务 1：验签快照

- `src/governance/constitution.ts`：加入 `openConstitution(options): () => readonly GuardRule[]`，固定路径和公钥，用实际文件字节验签，只缓存最近一次成功校验的文件对；冻结规则和匹配字段。验证 `RuleMatch` 的字段、数组和正则，拒绝未知字段与不合法类别。
- `src/governance/constitution.test.ts`：使用临时 Ed25519 密钥测试合法替换、两份文件分步替换、损坏和签名正确但结构错误等情形。
- 先运行 `node --test src/governance/constitution.test.ts`，确认新增场景未实现；实现后复跑，预期全部通过。

### 任务 2：在已有守卫切换

- `src/governance/{aggregates,leak,guard,gateway}.ts`：将读取函数接到现有 `RuleBook`；先核对与习得规则是否重名，再替换宪法数组、增加代际。失败只告警并保留生效快照。票据绑定判定前的代际，执行前刷新，代际变更时拒绝该票据；补偿也参与检查。
- `scripts/host/engine.ts`：固定引擎的签名信任锚，在握手建立规则库并供运行复用。`scripts/run-task.ts`：沿用 `loadRuleBook` 默认热加载路径。stderr 用于告警，不污染 JSON-RPC stdout。
- `src/governance/constitution.test.ts`：同一守卫从允许变拦截；无效更新保持原判定；习得规则不丢；旧票据不触及执行器。`scripts/host/engine.test.ts`：同一引擎在运行中发现换版，无需第二次握手。

### 任务 3：回归与说明

- `TASK.md`、`doc/手机操作 Agent 底座与进化机制决策记录.md`：记录发布与故障语义。
- 运行 `npm run typecheck` 与 `npm test`，预期通过。不使用真机，也不读取真实签名私钥。
- 当前目录没有 Git 元数据，不能创建专用 worktree，也不提交。
