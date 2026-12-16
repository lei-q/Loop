---
name: scope-guard
description: 用机制（hook + 脚本）而不是提示词来强制范围：写文件前按任务单 allow/deny 拦截、收工前检查越界、统计越界率/一次通过率/平均文件数。用于安装或排查范围守卫、激活/收尾任务、处理 hook 拦截信息、处理"范围变更请求"、使用 git worktree 并行任务、查看范围蔓延指标。遇到 "[scope-guard] 拦截" 的报错，或用户提到范围蔓延、越界修改、改了不该改的文件时使用。
---

# scope-guard：用机制限制范围

> **路径约定**：下文 `<skills>` 指本 skill 所在目录的上一级——脚本安装时是项目的 `.claude/skills`，插件安装时是插件的 `skills/` 目录（加载本 skill 时的 Base directory 即可推出）。给人看的命令请展开成**绝对路径**。

与语言无关：只依赖 git 和 Python 3 标准库，适用于任何技术栈。

## 组成

| 脚本 | 作用 | 谁调用 |
|---|---|---|
| `pretool_guard.py` | PreToolUse hook：Edit/Write 前按 allow/deny 拦截；无激活任务时禁止改代码；锁定任务单 | Claude Code 自动 |
| `stop_guard.py` | Stop hook：收工前发现越界则打回一次 | Claude Code 自动 |
| `activate.py` | 校验任务单、记录基线 commit、写 `.tasks/ACTIVE` | **只能人执行** |
| `check_scope.py` | 随时对照任务单检查当前改动 | AI/人 |
| `finish_task.py` | 范围检查 → 验证闸门 → 记指标 → 关闭任务 | AI/人 |
| `metrics_report.py` | 越界率、首次通过率、平均文件数 | 人 |

## 两种安装方式（二选一，不要同时装，否则 hook 会重复执行）

**A. 脚本安装**：`python3 <kit>/install.py <项目根目录>`（目录不存在会创建，不是 git 仓库会 `git init`）。复制 skills/agent 到项目 `.claude/`，写入 hooks 到 `.claude/settings.json`，创建 `.tasks/`。

**B. 插件安装**：
```
/plugin marketplace add <kit 目录或仓库>
/plugin install ai-scope-kit@ai-scope-kit-marketplace
```
本地试用也可 `claude --plugin-dir <kit 目录>`。hooks 由插件的 `hooks/hooks.json` 提供，无需改 `settings.json`。首次在项目里运行一次 `python3 <skills>/scope-guard/scripts/init_project.py`（创建 `.tasks/` 与 `.gitignore` 条目），并提交。

## 被拦截时怎么办

读 hook 返回的原因。**不要换工具/换路径/用 Bash 重定向绕过**（Bash 的 `sed -i`、`>` 同样违规，收工时会被 diff 检查抓到）。三选一：
1. 其实不需要改它 → 换实现方式，留在 allow 内
2. 必须改 → 在 `.tasks/<ID>.requests.md` 追加 `## SCR-n`（文件/原因/不改的后果/替代方案），然后**停止**，等人
3. 是顺手发现的问题 → 记 `.tasks/backlog.md`，不修

## 人处理范围变更请求

- 同意：改任务单 allow（或拆新任务），重新 `activate`；不同意：让 AI 走替代方案
- 同一任务出现 ≥2 条 SCR，通常说明任务拆得不对或模块耦合太高 → 回到 task-contract 重拆，或交给 module-boundaries 排查

## 并行任务：git worktree

```bash
git worktree add ../wt-T-002 -b task/T-002     # 任务单需先提交，或在 worktree 内起草
cd ../wt-T-002 && claude
```
`.tasks/ACTIVE` 被 gitignore，每个 worktree 各自激活，互不影响。

## 边界

- hook 只能拦"工具写文件"；Bash 里的写入靠 Stop hook 和 `finish_task.py` 的 git diff 兜底
- 激活时要求工作区干净，否则基线被污染
- 应急：`SCOPE_GUARD=off`（关闭）/ `warn`（只提示）。不要把它写进 CLAUDE.md 让 AI 自己用
- 指标解读：越界率 <10%、平均文件数 ≤5 为健康；文件数持续上升 → 问题在架构，不在 AI
