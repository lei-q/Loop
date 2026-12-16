# Python / FastAPI 模块边界速查

## 布局（package-by-feature）
```
app/
 ├─ main.py                 ← 组装根：include_router、依赖注入；允许依赖所有模块
 ├─ shared/                 ← 极小的纯技术共享（配置、时间、ID）；禁止业务逻辑
 └─ orders/
     ├─ api.py              ← 对外公开接口：函数/Protocol/事件/DTO（唯一可被别的模块导入）
     ├─ router.py → service.py → repository.py   ← 模块内分层，单向
     ├─ domain.py           ← 纯业务规则，不 import fastapi/sqlalchemy
     ├─ models.py schemas.py  ← ORM 模型 / Pydantic 模型（模块私有）
     └─ MODULE.md
```
## 跨模块
- 同步：导入对方 `api.py`；需要解耦用 Protocol + 依赖注入（`Depends`）
- 异步：进程内事件总线或任务队列；事件类放发布方 `api.py`
- 禁止：导入对方 models / repository / service；共享 ORM 模型；跨模块 relationship（存对方 ID）

## 工具（强制边界）
- **import-linter**：`assets/python-fastapi/importlinter.pyproject.toml`（layers：模块方向 + 模块内分层；forbidden：domain 纯净）
- 冻结存量：`scripts/freeze_importlinter.py` 生成 `ignore_imports` 清单，粘进对应 contract；治理一处删一行
- 类型：mypy/pyright 严格度只增不减；ruff 管风格与简单 bug
- verify.sh 自动识别 `[tool.importlinter]`、ruff、mypy、pytest

## 数据
- 每模块拥有自己的表；Alembic 迁移按模块打标签，任务单 deny 默认含 `alembic/versions/**`
- 数据结构变更独立成任务，先于使用它的功能任务

## 反模式
`utils.py` 垃圾场 · router 里直接写 SQL · Pydantic 模型与 ORM 模型混用 · 循环导入用函数内 import 糊过去（这是边界错了的信号）· 全局可变单例
