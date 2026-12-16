---
name: context-discipline
description: 管理 Claude Code 的上下文与验证（Java/Python/TS/JS/Rust 通用）：精简 CLAUDE.md（渐进式披露）、一个任务一个会话、探索交给子代理、验证闸门（编译/测试/静态检查必须过）、独立 review 子代理对照任务单审查 diff、把业务规则沉淀成测试。用户提到 CLAUDE.md/AGENTS.md、上下文太长、模型变笨/忘事、会话管理、测试没跑就说完成、AI 改坏别的功能、代码审查时使用。
---

# context-discipline：上下文与验证

> **路径约定**：下文 `<skills>` 指本 skill 所在目录的上一级——脚本安装时是项目的 `.claude/skills`，插件安装时是插件的 `skills/` 目录（加载本 skill 时的 Base directory 即可推出）。给人看的命令请展开成**绝对路径**。

## 1. CLAUDE.md：只写推断不出来的

- 按栈选模板：`assets/CLAUDE.md.<java-spring-boot|python-fastapi|typescript-nestjs|javascript-express|rust-axum>.template`，复制为项目根 `CLAUDE.md` 后填空。**≤100 行**。体检时逐行问："删掉它，Claude 读代码能知道吗？" 能 → 删。
- 只放：构建/验证命令、必须遵守的工作流、业务术语、红线、"去哪找更多"的指路。
- 渐进式披露：根文件只指路，模块细节放各模块 `MODULE.md`、`docs/`，用到才读。
- 不放：目录树、技术栈介绍、代码风格（交给 formatter/checkstyle）、会过期的进度。
- 红线要可检验。能写成 ArchUnit/lint/测试的，就不要只写在 CLAUDE.md 里。

## 2. 会话纪律

- **一个任务一个会话**。任务完成（finish_task 通过）后 `/clear` 或开新会话。
- 计划、决策写进任务单/文件，不留在对话里；会话变长后宁可新开会话重读任务单，也不要依赖长对话。
- 探索性阅读（"这个流程在哪些类里"）交给 Explore 子代理，只取摘要。
- 主会话只读任务单的"必读上下文"。需要更多时，先问自己：是任务边界划错了，还是耦合太高？后者去 module-boundaries。
- 发现自己在重复纠正同一件事 ≥2 次：停，`/clear`，把纠正写进任务单后重开。

## 3. 验证闸门

`scripts/verify.sh`（自动识别 Java/Python/Node(TS,JS)/Rust，可多栈并存，快速失败，输出压缩）。各栈跑的内容：
- Java：`mvn/gradle verify`（含 ArchUnit）
- Python：ruff check/format、mypy、lint-imports、pytest（配置存在才跑）
- Node：package.json 里的 `lint`、`typecheck`、`arch`、`test` 脚本（缺哪个跳过哪个，建议补齐）
- Rust：`cargo fmt --check`、`clippy -D warnings`、`cargo test --all`
`VERIFY_DRY=1` 可只看将执行的命令；`VERIFY_CMD` 可整体覆盖。

完成的定义：1. 范围检查通过 2. `verify.sh` 通过 3. 验收测试全绿。

铁律：不为通过而删/弱化断言，不跳过/禁用测试（`@Disabled`、`pytest.mark.skip/xfail`、`it.skip`、`#[ignore]`、`-DskipTests`）。验证失败 → 在 allow 范围内修；修不了 → SCR。

## 4. 独立 review

收尾后调用 `scope-reviewer` 子代理（`agents/scope-reviewer.md`）："用 scope-reviewer 审查 T-NNN"。
它在全新上下文里只看 diff 和任务单：越界、漏验收、弱化测试、悄悄改行为。有问题的结论回到主会话修，不要让实现者自己评自己。

## 5. 业务规则沉淀为测试

- 每条业务规则/不变量一个命名清晰的测试，如 `refund_isRejected_whenOrderAlreadyShipped`
- 术语表放 `docs/domain/glossary.md`，CLAUDE.md 只指路
- 线上缺陷修复必留回归测试——这是让"改 A 破坏 B"变得可发现的核心
