---
name: module-boundaries
description: 降低"完成一个任务所需理解的上下文"：审计模块耦合与真实改动足迹，用各语言的边界工具强制依赖方向（存量代码先冻结旧债），为模块写 MODULE.md 契约，规划拆分/重构任务。支持 Java/Spring Boot、Python/FastAPI、TypeScript/NestJS、JavaScript/Express、Rust/axum。用户提到架构、耦合、拆模块、包结构、循环依赖、依赖混乱、一个需求要改很多文件、AI 在大项目里越来越慢越来越错、ArchUnit、import-linter、dependency-cruiser 时使用。
---

# module-boundaries：让"需要读的"和"可能改的"都变小

> **路径约定**：下文 `<skills>` 指本 skill 所在目录的上一级——脚本安装时是项目的 `.claude/skills`，插件安装时是插件的 `skills/` 目录（加载本 skill 时的 Base directory 即可推出）。给人看的命令请展开成**绝对路径**。

根因判断：AI 在大项目里变差，往往不是代码总量，而是**每个任务被迫加载的上下文太多**。目标指标：**多数任务 ≤5 个文件、≤2 个模块**。

## 流程

### 1. 先量化，别凭感觉
```bash
python3 <skills>/module-boundaries/scripts/audit_coupling.py --since 6.months
# 常用参数: --lang java|python|ts|js|rust  --src <模块的父目录>  --depth 2
```
自动识别语言与源目录。输出：模块依赖、**循环依赖**、扇入/扇出、**近期每个提交平均碰多少文件/模块**、最常一起被改的模块对。
读结果看三件事：① 有环的模块 ② 扇入极高的"万能模块"（utils/common/shared）③ 经常一起改的模块对（隐性耦合）。
`--src` 指"其子目录就是业务模块"的目录：Java `src/main/java`、Python `app`、TS/JS `src`、Rust workspace `crates`。

### 2. 只治理最痛的 1–2 个
选"改动最频繁 × 耦合最高"的模块。不要全局大重构。治理动作作为独立 `type: refactor` 任务走 task-contract（行为不变，先有保护测试）。

### 3. 用本语言的工具把边界变成会失败的检查（存量先冻结）

| 栈 | 工具 | 模板 | 冻结存量的办法 |
|---|---|---|---|
| Java / Spring Boot | ArchUnit | `assets/java-spring-boot/` | `FreezingArchRule.freeze` + archunit_store |
| Python / FastAPI | import-linter | `assets/python-fastapi/` | `scripts/freeze_importlinter.py` 生成 `ignore_imports` |
| TypeScript / NestJS | dependency-cruiser | `assets/typescript-nestjs/` | `--output-type baseline` + `--ignore-known` |
| JavaScript / Express | dependency-cruiser | `assets/javascript-express/` | 同上 |
| Rust / axum | `pub(crate)` + cargo metadata 架构测试 | `assets/rust-axum/` | `KNOWN_VIOLATIONS` 白名单 |

原则：**冻结现状，只让债务减少**。治理一处，删一条冻结记录。新增违规一律让构建失败（verify.sh 会跑到）。
各栈的布局、跨模块通信、数据归属、反模式见 `references/<栈>.md`。

### 4. 给模块写契约 `MODULE.md`
用 `assets/MODULE.md` 模板：职责、公开接口、不变量、禁止事项、改动前必读。AI 改某模块前只读这一页，不必读整个模块。写不出"不变量"说明边界还没想清楚。

### 5. 复查
每完成一次治理，重跑 audit，对比"每提交平均文件数/模块数"。不降，说明拆错了边界。

## 通用手法（各栈相同）
按业务域分模块 · 每模块一个窄的公开出口，其余私有 · 跨模块同步调用走公开出口，异步走事件 · 不共享持久化模型，用 ID 引用 · 每个模块拥有自己的表与迁移 · `shared` 只放纯技术件

## 何时再进一步
边界检查稳定后，才考虑物理隔离：Java 拆 Maven/Gradle 子模块或 Spring Modulith；Python 拆独立包；TS/JS 用 monorepo workspaces；Rust 已是 workspace。成本最高，放最后。
