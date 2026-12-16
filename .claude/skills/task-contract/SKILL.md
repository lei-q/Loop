---
name: task-contract
description: （Java/Python/TS/JS/Rust 通用）在开始任何功能开发、缺陷修复、重构之前，把需求写成"任务单"（目标/Non-goals/允许修改的路径/验收测试/所需上下文）作为范围契约。用户说"做个XX功能""加一个接口""修这个bug""重构XX""新需求""帮我实现"时必须先用本 skill，即使用户没提"任务单"或"范围"。也用于拆分过大的需求、判断一个任务是否该拆。
---

# task-contract：范围契约

> **路径约定**：下文 `<skills>` 指本 skill 所在目录的上一级——脚本安装时是项目的 `.claude/skills`，插件安装时是插件的 `skills/` 目录（加载本 skill 时的 Base directory 即可推出）。给人看的命令请展开成**绝对路径**。

目的：让"允许改什么、做到哪算完"在写代码前就被固定下来，且可被机器检查。没有任务单，不写代码。

## 生命周期

```
起草(AI) → 审批(人) → 激活(人) → 先写验收测试(AI) → 实现(AI) → finish_task(AI/人) → 审查
```

AI 只负责第 1、4、5 步。**AI 不得自行激活任务单**，起草完停下来等人。

## 起草步骤

1. **判断类型**：feature / bugfix / refactor 三选一。同时含两类就拆成两个任务，先后顺序写明。重构与功能混做是范围蔓延的最大来源。
2. **摸底（只为划边界）**：定位涉及的模块。大范围阅读交给 Explore 子代理，只要摘要，不要把一堆文件读进主会话。
3. **用脚本创建骨架**（自动编号、按技术栈预置 deny 默认值：构建/依赖/迁移/配置）：
   ```bash
   python3 <skills>/task-contract/scripts/new_task.py "一句话标题" --type feature \
     --allow 'src/orders/**' --allow 'tests/orders/**'
   ```
   再把生成的 `.tasks/T-NNN.md` 里的 TODO（目标/Non-goals/验收/必读上下文）填完。模板见 `assets/task-template.md`。
4. **逐项自检**：
   - 目标是否是一句话的业务结果（不是技术动作）
   - Non-goals 至少 3 条，要点名"诱人的顺手活"：重命名、顺手重构、升级依赖、改格式、补无关测试、改公共 DTO、改配置/迁移
   - allow 具体到目录或文件，不允许写 `src/**` 或 `**`；测试目录要显式写进 allow；deny 已含构建/依赖/迁移/全局配置，按需追加
   - 验收列的是**可观察行为 + 具体断言**，不是"测试通过"
   - 上下文只列必读文件，≤8 个
   - 预估 allow 命中 ≤8 个文件、改动 ≤400 行；估不出或超出 → 拆分
5. **停下**，输出任务单摘要，请人审批，并提示：
   `! python3 <skills>/scope-guard/scripts/activate.py T-NNN`

## 激活后的实现规则

1. 先在 allow 范围内写**验收测试**，确认它们因正确原因失败（红），再写实现。
2. 只改 allow 内的文件。被 hook 拦截时不要换路径绕过。
3. **越界即停**：必须改范围外的东西时，在 `.tasks/T-NNN.requests.md` 追加：
   ```
   ## SCR-1
   - 文件: ...
   - 为什么必须改: ...
   - 不改的后果: ...
   - 替代方案: ...
   ```
   然后**停止工作**，等人决定（人会改任务单或拆新任务）。
4. 顺手发现的问题（坏味道、潜在 bug）只记到 `.tasks/backlog.md`，**不修**。
5. 不得为通过而弱化测试：不删断言、不加 `@Disabled`、不改期望值迎合实现。
6. 做完运行 `python3 <skills>/scope-guard/scripts/finish_task.py`，失败就在范围内修到通过。

更多写法与反例见 `references/writing-good-tasks.md`。
