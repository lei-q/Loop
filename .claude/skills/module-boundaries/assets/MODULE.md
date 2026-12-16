# 模块：<名称>

## 职责（一句话，边界内的事）
TODO

## 不负责（常被误放进来的）
- TODO

## 公开接口（唯一允许被其他模块依赖的）
- TODO 公开出口（Java: `...<module>.api.XxxApi`；Python: `<module>/api.py`；TS/JS: `<module>/index.*`；Rust: crate 的 `pub` 项 / `*_api` crate）— 能力描述
- 领域事件：`XxxCreatedEvent`（发布）/ 订阅了：TODO

## 数据归属
- 表：TODO（仅本模块读写；他人通过 api 访问）
- 迁移脚本目录/前缀：TODO

## 不变量（改动不得破坏；每条对应至少一个测试）
- TODO 例：订单状态只能 CREATED→PAID→SHIPPED→DONE，REFUNDED 仅可由 PAID 进入
- TODO 例：金额 BigDecimal，scale=2，HALF_UP

## 禁止事项
- 不得依赖其他模块的私有实现 / 持久化层 / 实体模型
- TODO

## 改动前必读
- TODO 最多 3 个关键类/文档

## 对应测试入口
- TODO 测试类
