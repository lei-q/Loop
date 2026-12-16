# TypeScript / NestJS 模块边界速查

## 布局
```
src/
 ├─ main.ts app.module.ts   ← 组装根
 ├─ shared/                 ← 极小的纯技术共享（配置、日志、通用 pipe/filter）
 └─ orders/
     ├─ index.ts            ← 公开出口：只导出 Service 接口/事件/DTO 类型
     ├─ api/                ← 可选：对外 DTO 与接口
     ├─ domain/             ← 纯业务规则，不依赖 @nestjs/*、ORM
     ├─ internal/           ← 私有实现（repository、entity、mapper）
     ├─ orders.module.ts orders.controller.ts orders.service.ts
     └─ MODULE.md
```
## 跨模块
- Nest 层面：`OrdersModule` 只 `exports` 需要公开的 provider；别的模块 `imports: [OrdersModule]` 再注入
- 解耦：`@nestjs/event-emitter` 事件；事件类型放发布方 `index.ts`
- 禁止：深层 import 对方 `internal/`；把对方 Repository/Entity 放进自己的 providers；`forwardRef` 循环依赖（边界错了的信号）

## 工具（强制边界）
- **dependency-cruiser**：`assets/typescript-nestjs/dependency-cruiser.cjs`（无环、跨模块只经 index/api、domain 无框架依赖、生产不依赖测试）
- 冻结存量：`npm run arch:baseline` 生成 `.dependency-cruiser-known-violations.json` 并提交；`arch` 脚本带 `--ignore-known`
- 注意：dependency-cruiser 需要受支持的 `typescript` 版本；它提示不支持时按其文档选版本
- tsconfig：`strict: true`、`noUncheckedIndexedAccess`；ESLint 加 `no-restricted-imports` 作第二层防线
- verify.sh 识别 package.json 的 `lint` / `typecheck` / `arch` / `test` 脚本（缺哪个不跑哪个，建议都补齐）

## 数据
- 每模块拥有自己的 entity/表；迁移目录默认 deny；金额用整数最小单位

## 反模式
`common` 万能模块被所有模块 import · Controller 里写业务 · Entity 当 DTO 直接返回 · `any` 蔓延 · 共享的 God Service
