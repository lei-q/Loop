# Spring Boot 模块边界手法速查

## 包结构（package-by-feature）
```
com.acme
 ├─ order
 │   ├─ api/          ← 对外：接口、DTO、事件（唯一可被别的模块依赖）
 │   ├─ internal/     ← 私有：service、repository、entity、controller 的实现细节
 │   └─ MODULE.md
 ├─ payment ...
 └─ shared/           ← 极小的纯技术共享（时间、ID、通用异常）；禁止业务逻辑，严禁变成 common 垃圾场
```
Controller 可放 `web/`（属于模块自己，访问 internal 没问题），但不要被别模块依赖。

## 跨模块通信
- 同步：调用对方 `api` 接口（接口在 api，实现在对方 internal，Spring 注入）
- 异步/解耦：`ApplicationEventPublisher` + `@TransactionalEventListener(phase = AFTER_COMMIT)`；事件类放发布方 api 包
- 禁止：直接注入对方 Repository、直接 new 对方 internal 类、共享 Entity

## 数据
- 跨模块不做 JPA 关联（`@ManyToOne` 指向别模块实体）；存对方的 ID，需要数据时走 api
- 一表一属主；跨模块 SQL join 用只读查询视图或专门的查询 API，并在 MODULE.md 登记
- 迁移脚本按模块分前缀（如 `V20260101__order_add_refund.sql`），任务单 deny 默认包含迁移目录，数据结构变更独立成任务

## 事务边界
- 事务只包在模块的 api 实现（应用服务）上；不要让一个事务跨越多个模块的 internal
- 跨模块一致性用事件 + 补偿/幂等，不靠大事务

## 渐进迁移旧代码
1. 先加 ArchUnit + freeze（零改动，只是冻结现状）
2. 挑最热模块，建 api/internal 包，把对外被引用的类型移到 api（纯移动重构任务，行为不变）
3. 外部调用方改为依赖 api，删 freeze 记录
4. 重跑 audit_coupling，对比每提交文件数/模块数

## 反模式
- `common`/`util`/`model` 万能包，被所有模块依赖
- 巨型 Service（>1000 行）横跨多个业务域
- DTO/Entity 混用，一个类到处飞
- 在 Controller 里写业务逻辑，导致改规则必须动 Web 层
