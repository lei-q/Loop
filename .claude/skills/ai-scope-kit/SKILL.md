---
name: ai-scope-kit
description: 限制 AI 编程"范围蔓延"的总入口：用任务单（契约）+ hook（机制）+ 边界工具（降耦合）+ 验证闸门，让 Claude Code 在大型项目（Java/Spring Boot、Python/FastAPI、TypeScript/NestJS、JavaScript/Express、Rust/axum）里每次只做一件事、只改允许的文件、改完必须验证。只要用户开始新需求/修 bug/重构、提到范围蔓延、越界修改、顺手重构、AI 改坏别的功能、项目变大后 AI 变慢变差、想建立 AI 编程规范/工作流，或遇到 "[scope-guard] 拦截" 提示，就先用本 skill 判断该走哪一步，再进入对应的子 skill，即使用户没有提到"任务单"或"范围"。
---

# ai-scope-kit：AI 编程的范围控制套件

> **路径约定**：下文 `<skills>` 指本 skill 所在目录的上一级——脚本安装时是项目的 `.claude/skills`，插件安装时是插件的 `skills/` 目录。给人看的命令请展开成**绝对路径**。

## 要解决的问题

项目变大、业务变复杂后，AI 编程效率和质量下降，常见根因有三个：

1. **范围没有边界**：任务只是一句自然语言，模型只能靠猜决定做到哪儿，于是顺手重构、改无关文件、扩大需求。
2. **必须读的上下文太多**：模块高度耦合，改一个功能要加载大量文件，注意力被稀释。
3. **没有验证闭环**：AI 改 A 破坏 B 没人发现，错误累积，后面每一步都建立在错误之上。

本套件的两个目标：**用代码解决业务问题；严格限制范围蔓延**。做法是把"需要理解的范围"和"允许修改的范围"都缩小到可以被机器检验。

## 组成

| 层 | 组件 | 作用 | 何时用 |
|---|---|---|---|
| 1 任务单 | `task-contract` | 把需求写成契约：目标、Non-goals、allow/deny 路径、验收测试、必读上下文 | 任何开发/修复/重构开始前 |
| 2 机制强制 | `scope-guard` | hook 拦截越界写入；收工检查；越界即停；统计指标 | 安装守卫、激活/收尾任务、被拦截时 |
| 3 降低上下文 | `module-boundaries` | 耦合审计、各语言边界工具（存量先冻结）、MODULE.md 契约 | 任务总要改很多文件、有循环依赖、规划重构时 |
| 4 上下文与验证 | `context-discipline` | 精简 CLAUDE.md、会话纪律、多栈验证闸门 | 搭建/体检 CLAUDE.md、完成前验证、会话变长变笨时 |
| 审查 | `scope-reviewer` 子代理 | 全新上下文里对照任务单审 diff | 任务完成后 |

另有两个 hook（`PreToolUse` 拦截写入、`Stop` 收工检查），由 `install.py` 写入项目的 `.claude/settings.json`。

## 该用哪个 skill（路由）

| 用户在说什么 | 去哪 |
|---|---|
| "做个XX功能 / 加接口 / 修这个 bug / 重构XX / 新需求" | `task-contract`（先起草任务单，不写代码） |
| "被拦截了 / hook 报错 / 要改范围外的文件 / 并行开几个任务 / 看越界率" | `scope-guard` |
| "代码耦合 / 循环依赖 / 一个需求改十几个文件 / 要拆模块 / ArchUnit、import-linter、dependency-cruiser" | `module-boundaries` |
| "CLAUDE.md 怎么写 / 上下文太长 AI 变笨 / 没跑测试就说完成 / 要 code review" | `context-discipline` |
| "怎么接入这套东西 / 整体流程是什么" | 本文档 |

## 标准工作流

```
起草任务单(AI) → 人审批 → 人激活 → 先写验收测试(AI) → 实现(AI) → finish_task(AI/人) → scope-reviewer 审查 → /clear
```

| 步骤 | 谁 | 命令/动作 |
|---|---|---|
| 1. 起草 | AI | `python3 <skills>/task-contract/scripts/new_task.py "标题" --type feature --allow '<路径>' ...`，再填目标/Non-goals/验收/必读上下文，然后**停下** |
| 2. 审批 | 人 | 读 Non-goals 和验收断言（看断言，不只看数量） |
| 3. 激活 | **只能人** | `! python3 <skills>/scope-guard/scripts/activate.py T-001`（校验任务单、记录基线、锁定任务单） |
| 4. 验收测试 | AI | 先在 allow 内写测试，确认因正确原因失败（红） |
| 5. 实现 | AI | 只改 allow 内文件；越界即停，写范围变更请求 |
| 6. 收尾 | AI/人 | `python3 <skills>/scope-guard/scripts/finish_task.py`（范围检查 → verify.sh → 记指标 → 关闭） |
| 7. 审查 | AI | "用 scope-reviewer 审查 T-001" |
| 8. 清场 | 人 | `/clear` 或新开会话；下一个任务重新开始 |

## Claude 必须遵守的硬规则

1. **没有已激活的任务单，不改代码。** 没有就用 `task-contract` 起草，然后停下等人。
2. **不得自行激活或修改任务单**，不得编辑 `.tasks/ACTIVE`、`.claude/`。
3. **只改 allow 内的文件。** 被 hook 拦截时不要换路径、换工具、用 Bash 重定向绕过。
4. **越界即停**：必须改范围外的东西时，在 `.tasks/<ID>.requests.md` 追加 `## SCR-n`（文件 / 为什么必须改 / 不改的后果 / 替代方案），然后停止工作，等人决定。
5. **顺手发现的问题只记 `.tasks/backlog.md`，不修。** 重构与功能不混在同一个任务里。
6. **不弱化测试**：不删断言、不改期望值迎合实现、不跳过/禁用测试（`@Disabled`、`skip`/`xfail`、`it.skip`、`#[ignore]`、`-DskipTests`）。
7. **未通过 `verify.sh` 不得声明完成。**
8. 一个任务一个会话；计划写进文件，不留在对话里；大范围阅读交给 Explore 子代理，只要摘要。

## 约定的目录与文件

```
<项目根>/
├─ .claude/
│   ├─ settings.json            ← hooks（install.py 写入）
│   ├─ agents/scope-reviewer.md
│   └─ skills/{task-contract,scope-guard,module-boundaries,context-discipline}/
├─ .tasks/
│   ├─ T-001.md                 ← 任务单（frontmatter: allow/deny/max_files/max_diff_lines）
│   ├─ T-001.requests.md        ← 范围变更请求（AI 唯一能写的任务相关文件）
│   ├─ backlog.md               ← 顺手发现的问题
│   ├─ metrics.jsonl            ← 完成任务的指标
│   ├─ ACTIVE                   ← 当前激活任务（gitignore，每个 worktree 各自一份）
│   └─ .last-verify.log         ← 最近一次验证的完整日志（gitignore）
├─ CLAUDE.md                    ← ≤100 行，按栈模板填写
└─ <各模块>/MODULE.md           ← 模块契约
```

任务单 frontmatter 示例：

```yaml
---
id: T-001
title: 订单退款
type: feature            # feature | bugfix | refactor，不得混合
status: draft            # draft → in-progress → done（脚本维护）
allow:
  - app/orders/**
  - tests/orders/**
deny:                    # deny 优先于 allow
  - pyproject.toml
max_files: 8
max_diff_lines: 400
---
```

## 支持的技术栈

| 栈 | 框架 | 边界工具 | 冻结存量的办法 | verify.sh 自动运行 |
|---|---|---|---|---|
| Java | Spring Boot | ArchUnit | `FreezingArchRule` | mvn/gradle verify |
| Python | FastAPI | import-linter | `freeze_importlinter.py` 生成 `ignore_imports` | ruff · mypy · lint-imports · pytest |
| TypeScript | NestJS | dependency-cruiser | baseline + `--ignore-known` | `lint` · `typecheck` · `arch` · `test` 脚本 |
| JavaScript | Express | dependency-cruiser | 同上 | 同上（建议加 `checkJs` 类型检查） |
| Rust | axum | `pub(crate)` + cargo metadata 架构测试 | `KNOWN_VIOLATIONS` 白名单 | fmt · clippy `-D warnings` · test |

范围守卫（任务单、hook、指标）与语言无关，只依赖 git 和 Python 3 标准库。

## 首次接入清单

1. **安装（二选一）**：
   - 脚本安装：`python3 install.py <项目根目录>`（目录不存在会创建，非 git 仓库会 `git init`），然后提交 `.claude`、`.tasks`、`.gitignore`。
   - 插件安装：`/plugin marketplace add <kit 目录或仓库>` → `/plugin install ai-scope-kit@ai-scope-kit-marketplace`；在项目里运行一次 `python3 <skills>/scope-guard/scripts/init_project.py` 并提交。不要两种方式同时装（hook 会重复执行）。
2. **体检**：`python3 <skills>/module-boundaries/scripts/audit_coupling.py --since 6.months`，记下"每提交平均文件数/模块数"作为基线。
3. **CLAUDE.md**：从 `context-discipline/assets/CLAUDE.md.<栈>.template` 复制并填空，≤100 行，只写 AI 从代码推断不出来的东西。
4. **冻结边界债务**：选对应栈的边界工具模板，先冻结存量违规，只让新增违规失败；再挑最痛的 1–2 个模块治理。
5. **补齐验证脚本**：Node 项目确保有 `lint`/`typecheck`/`arch`/`test`；Python 配好 ruff/mypy/pytest；确认 `bash <skills>/context-discipline/scripts/verify.sh` 本地能跑通。
6. **第一个任务**：挑一个小而独立的需求走完整个循环，再逐步推广。建议先用 `SCOPE_GUARD=warn` 试运行一两个任务，确认 hook 行为符合预期。

## 指标与健康阈值

每周运行 `python3 <skills>/scope-guard/scripts/metrics_report.py`：

| 指标 | 健康值 | 偏离时说明什么 |
|---|---|---|
| 越界修改率 | < 10% | 任务单 allow 划得不准，或 AI 没有遵守越界即停 |
| 一次通过率 | 持续上升 | 验收测试质量、任务粒度有问题 |
| 平均文件数/任务 | ≤ 5 | **持续上升 = 问题在架构，不在 AI**，转 `module-boundaries` |
| 每任务范围变更请求 | 低且下降 | 偏高 = 边界划得不准或耦合严重 |

## 排障

| 现象 | 处理 |
|---|---|
| `[scope-guard] 当前没有激活的任务单` | 用 `task-contract` 起草并等人激活；不要尝试绕过 |
| `[scope-guard] 拦截：<文件> 不在 allow 范围内` | 评估是否真的需要改；需要则写 SCR 并停下，否则换实现方式 |
| 激活失败：任务单不合格 | 补全 allow、目标、Non-goals、验收，清掉所有 TODO |
| 激活失败：工作区不干净 | 先提交或暂存，否则基线会被污染（确需时 `--force`） |
| `finish_task.py` 范围检查失败 | 回滚越界改动，或写 SCR 申请变更 |
| `verify.sh` 失败 | 看 `.tasks/.last-verify.log`，在 allow 内修；修不了就写 SCR，不要弱化测试 |
| 应急关闭守卫 | `SCOPE_GUARD=off`（关闭）/ `warn`（只提示），由人设置，不写进 CLAUDE.md |
| 并行多个任务 | `git worktree add ../wt-T-002 -b task/T-002`，每个 worktree 各自激活 |

## 已知边界

- hook 只能拦截"工具写文件"，Bash 里的 `sed -i`、重定向等写入靠 Stop hook 和 `finish_task.py` 的 git diff 事后兜底，不是事前拦截。
- 激活时要求工作区干净，基线是激活那一刻的 commit。
- `audit_coupling.py` 只做静态 import 分析，动态加载、反射和部分路径别名可能漏掉（TS/JS 用 `--alias` 补充）。
- 工具链模板（ArchUnit、import-linter、dependency-cruiser、cargo metadata 测试）需要按项目的包名、模块名和版本调整。
- 本套件降低范围蔓延的概率并让它可被发现，不能替代人对任务单和验收断言的审阅。
