---
id: T-NNN
title: TODO 一句话标题
type: feature            # feature | bugfix | refactor（不得混合）
status: draft            # draft → in-progress → done（由脚本维护）
allow:                   # 允许修改的路径，具体到目录/文件，支持 * ** ?
  - TODO src/main/java/com/acme/xxx/**
  - TODO src/test/java/com/acme/xxx/**
deny:                    # 即使在 allow 内也禁止（优先级更高）
  - pom.xml
  - build.gradle*
  - src/main/resources/db/migration/**
  - src/main/resources/application*.yml
max_files: 8
max_diff_lines: 400
---

## 目标
TODO 一句话业务结果（用户/业务视角，不写技术动作）。

## Non-goals（明确不做）
- TODO 不重命名/移动现有类
- TODO 不顺手重构 xxx
- TODO 不升级依赖、不改配置与数据库迁移

## 验收（先于实现，由人确认）
| # | 场景（Given/When） | 期望（具体断言） | 测试类#方法 |
|---|---|---|---|
| 1 | TODO | TODO | TODO |

## 必读上下文（≤8）
- TODO 路径或文档

## 业务规则/不变量
- TODO 本任务涉及的规则（金额精度、状态流转、幂等…）

## 已知风险/待人确认
- TODO
