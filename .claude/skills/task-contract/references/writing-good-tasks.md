# 写好任务单

## 目标：业务结果 vs 技术动作
- ✗ "重构订单服务并加上退款"
- ✗ "新增 RefundService 和 RefundController"
- ✓ "已支付订单在发货前可整单退款，退款成功后库存回补、订单状态变 REFUNDED"

## Non-goals 常用候选（按需挑）
重命名/移动类 · 抽公共基类 · 升级依赖或 Spring Boot 版本 · 调整日志/异常体系 · 修改公共 DTO/接口签名 ·
改 application.yml/迁移脚本 · 补与本任务无关的测试 · 格式化整文件 · 改其他模块的实现 · 性能优化

## 各技术栈 allow 常见写法
| 栈 | allow 示例 | 默认 deny（new_task.py 自动加） |
|---|---|---|
| Java/Spring Boot | `src/main/java/com/acme/order/refund/**`、`src/test/java/com/acme/order/refund/**` | pom.xml、build.gradle*、db/migration、application*.yml |
| Python/FastAPI | `app/orders/**`、`tests/orders/**` | pyproject.toml、*.lock、requirements*.txt、alembic/versions、.env* |
| TS/NestJS | `src/orders/**`（含 *.spec.ts）、`test/orders/**` | package.json、锁文件、tsconfig*、eslint/jest 配置、migrations |
| JS/Express | `src/orders/**`、`test/orders/**` | 同上 |
| Rust/axum | `crates/orders/**` | Cargo.toml、Cargo.lock、build.rs、rust-toolchain、migrations |

### Spring Boot 示例
```
allow:
  - src/main/java/com/acme/order/refund/**        # 本功能包
  - src/main/java/com/acme/order/api/RefundApi.java  # 需要暴露的窄接口，点名到文件
  - src/test/java/com/acme/order/refund/**
deny:
  - src/main/java/com/acme/order/internal/entity/** # 本任务不改实体 → 要改就走 SCR
```
需要加表/字段 → 单独起一个 `type: feature`、allow 只含迁移+实体的"数据结构"任务，先做先合并。

## 粒度
- 半天到一天可验收；allow 命中 ≤8 文件、diff ≤400 行
- 估不出来 = 没想清楚 = 先拆出一个"调研/探路"任务（只读，产出是文档，不改代码）
- 一个任务只回答一个验收问题

## 验收测试的好坏
- ✗ `assertNotNull(result)`、只断言 HTTP 200、mock 一切后 verify 调用次数
- ✓ 断言状态流转、金额（BigDecimal compareTo）、库存数量、幂等（重复调用结果一致）、权限拒绝
- 人审批时**读断言**，不要只看用例数量

## Bugfix 任务
先写一个能复现的失败测试（红），再改；allow 只含出错的类和对应测试；Non-goals 写"不修同类问题的其他位置"（记 backlog）。

## Refactor 任务
- 必须有"行为不变"的保护测试（characterization tests）先行，且不在本任务里改行为
- allow 限定在被重构模块内；deny 含所有其他模块
- 不夹带任何功能
