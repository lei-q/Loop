# JavaScript / Express 模块边界速查

JS 没有类型系统兜底，边界和测试要比 TS 项目更严格：约定 + 工具 + 测试三件套缺一不可。

## 布局
```
src/
 ├─ app.js server.js        ← 组装根：挂载路由、中间件
 ├─ shared/                 ← 极小的技术共享
 └─ orders/
     ├─ index.js            ← 公开出口（唯一可被别的模块 require/import 的文件）
     ├─ routes.js → service.js → repository.js   ← 模块内分层
     ├─ domain/             ← 纯业务规则，不依赖 express/ORM
     └─ MODULE.md
```
## 跨模块
- 只 `require('../payments')`（即 index.js），不得深层 `require('../payments/internal/xxx')`
- 解耦：EventEmitter/消息队列；事件名与载荷在发布方 index.js 导出并写进 MODULE.md
- 路由只做校验与转发；所有外部输入过 schema（zod/joi）

## 工具（强制边界）
- **dependency-cruiser**：`assets/javascript-express/dependency-cruiser.cjs`；`--output-type baseline` 冻结存量，`--ignore-known` 只拦新增
- **类型补强**：`// @ts-check` + JSDoc，配 `tsc --noEmit --allowJs --checkJs` 作为 `typecheck` 脚本（逐步扩大覆盖）
- ESLint：`no-restricted-imports`/`import/no-cycle`/`import/no-internal-modules` 作第二层防线
- verify.sh 识别 package.json 的 `lint` / `typecheck` / `arch` / `test` 脚本

## 测试
行为测试优先于单元 mock：用 supertest 对 HTTP 接口断言状态流转与金额；验收测试必须断言具体值。

## 反模式
route 里 `db.query` · 循环 require（运行时才暴露）· 全局可变对象跨模块共享 · 动态 `require(变量)` 绕过静态分析
